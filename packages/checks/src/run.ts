// Runs built-in checks over rows the caller already holds. Never fetches.
// Every result carries its coverage and one of three states: findings, none
// in the covered window, or not evaluated with a reason and its recovery.
// See docs/SPEC.md, "Checks".
import { groupedAggregate, scalarAt, timeAt, type AggregateRow, type FieldPath, type MissingFieldCount, type ScalarValue } from "./aggregate.js";
import type { CheckDefinition } from "./checks/definition.js";
import { builtInCheck } from "./checks/index.js";
import { gateCheck, partForResource, type CheckAccess } from "./gating.js";

export interface CheckWindow {
  /** ISO 8601 with Z. */
  readonly from: string;
  readonly to: string;
}

export interface CheckCoverageInput {
  /** Organization (tenant) the rows were read from. */
  readonly organization: string;
  /** Identifies the rows: a cache revision, or a run id and fetch time. */
  readonly revision: string;
  /** The window the rows were read for. Omitted: taken from the rows' own times. */
  readonly window?: CheckWindow | undefined;
  /** The read stopped at its row cap, so older rows may be missing. */
  readonly capped: boolean;
  /** The stored result has expired; its rows can no longer be trusted as complete. */
  readonly expired?: boolean | undefined;
  /**
   * The sign-in rows hold interactive sign-ins only. Graph `/auditLogs/signIns`
   * returns interactive sign-ins unless filtered otherwise, so this defaults to
   * true for sign-in checks. Ignored for other resources.
   */
  readonly interactiveOnly?: boolean | undefined;
}

export interface CheckCoverage {
  readonly organization: string;
  readonly service: string;
  readonly part: string;
  readonly resource: string;
  readonly revision: string;
  /**
   * The window the evaluated rows cover; null for inventory resources. When
   * capped, it starts at the first bucket boundary after the oldest row read,
   * because more rows at that timestamp may lie beyond the cap. It is never
   * the start of the asked period unless the cap cut only older rows.
   */
  readonly window: CheckWindow | null;
  /** The window the rows were read for, as given; null when none was given. */
  readonly askedWindow: CheckWindow | null;
  /** Rows evaluated: those inside the covered window, or without a readable time. */
  readonly rows: number;
  /** Rows the caller passed, before a capped read is trimmed to whole buckets. */
  readonly rowsRead: number;
  readonly capped: boolean;
  /** Null when the resource has no interactive and non-interactive split. */
  readonly interactiveOnly: boolean | null;
}

/**
 * Callers must never pass rows from a failed or partial read as if complete:
 * a failed read is not a run (or `capped`/`expired` when that is what
 * happened). Callers must always pass the organization's recorded grants in
 * `access.grantedScopes`; omitting it means a tenant connected before grants
 * were recorded, which grants every default part.
 *
 * Exception: an agent's `run-checks` step omits `grantedScopes`. Its rows come
 * only from a successful, fully paged Graph read in the same run, and access
 * is enforced at manifest parse (`services`, `requiresEntraTier`) and at run
 * preflight. Passing the recorded grants there would mark checks not
 * evaluated, for example for a partly granted part, over rows that were read.
 *
 * Field values are compared strictly by type. The cache and store projections
 * keep Graph's JSON types, so `status.errorCode` arrives as a number; a string
 * "0" is not 0 and counts as failed.
 */
export interface CheckRunInput {
  readonly rows: readonly AggregateRow[];
  readonly coverage: CheckCoverageInput;
  readonly access: CheckAccess;
}

export interface EvidenceSplitEntry {
  readonly value: ScalarValue;
  readonly rows: number;
}

export interface CheckFinding {
  /** Factual, code-written title with the threshold. */
  readonly title: string;
  /** Group key by field name. */
  readonly key: Readonly<Record<FieldPath, ScalarValue>>;
  /** UTC bucket, or null when the check has no time bucket. */
  readonly bucket: CheckWindow | null;
  readonly measure: { readonly name: string; readonly value: number };
  readonly measures: Readonly<Record<string, number>>;
  readonly threshold: number;
  readonly evidence: {
    /** Smallest distinct row ids of the group, capped. */
    readonly ids: readonly string[];
    readonly total: number;
    /** Rows of the group per value of the split field, for sign-ins the error code. */
    readonly split?: { readonly field: FieldPath; readonly values: readonly EvidenceSplitEntry[] };
  };
}

export type NotEvaluatedReason =
  | "service-part-not-granted"
  | "licence-below-tier"
  | "field-missing"
  | "capped"
  | "expired";

interface CheckResultBase {
  readonly check: { readonly id: string; readonly version: number; readonly name: string };
  readonly coverage: CheckCoverage;
}

export type CheckResult =
  | (CheckResultBase & {
      readonly state: "findings";
      readonly findings: readonly CheckFinding[];
      /** Rows set apart per missing field; never grouped. */
      readonly setApart: readonly MissingFieldCount[];
    })
  | (CheckResultBase & {
      readonly state: "none";
      /** "None in the covered window (from … to …)." */
      readonly message: string;
      readonly setApart: readonly MissingFieldCount[];
    })
  | (CheckResultBase & {
      readonly state: "not-evaluated";
      readonly reason: NotEvaluatedReason;
      readonly message: string;
      readonly recovery: string;
      /** The service part named when it is not granted. */
      readonly part?: string;
      readonly requiredLicence?: string;
      /** Required fields absent from every row. */
      readonly fields?: readonly FieldPath[];
    });

export function runCheck(check: CheckDefinition | string, input: CheckRunInput): CheckResult {
  const definition = typeof check === "string" ? builtInCheck(check) : check;
  if (!definition) throw new RangeError(`Unknown check: ${String(check)}`);
  const scope = timeScope(definition, input);
  const base: CheckResultBase = {
    check: { id: definition.id, version: definition.version, name: definition.name },
    coverage: coverageOf(definition, input, scope),
  };

  const gate = gateCheck(definition, input.access);
  if (!gate.allowed) {
    return {
      ...base,
      state: "not-evaluated",
      reason: gate.reason,
      message: gate.message,
      recovery: gate.recovery,
      part: gate.part.id,
      ...(gate.requiredLicence ? { requiredLicence: gate.requiredLicence } : {}),
    };
  }
  if (input.coverage.expired) {
    return {
      ...base,
      state: "not-evaluated",
      reason: "expired",
      message: "The stored rows have expired, so this check was not evaluated.",
      recovery: "Ask the question again to read the rows again, then run the checks.",
    };
  }
  if (input.coverage.capped && !definition.timeField) {
    // An inventory has no window to bound a capped read, so groups would be
    // partial counts presented as complete.
    return {
      ...base,
      state: "not-evaluated",
      reason: "capped",
      message: `The ${definition.resource} read stopped at its row cap after ${input.rows.length} rows, so this check was not evaluated.`,
      recovery: `Read every ${definition.resource} row without a cap, then run the checks again.`,
    };
  }
  if (scope.unbounded) {
    return {
      ...base,
      state: "not-evaluated",
      reason: "capped",
      message: `The ${definition.resource} read stopped at its row cap after ${input.rows.length} rows and ${scope.unbounded}, so no part of the window is known to be complete and this check was not evaluated.`,
      recovery: `Read ${definition.resource} for a shorter window so the read stays under its cap, then run the checks again.`,
    };
  }
  if (scope.rows.length > 0) {
    const absent = definition.requiredFields.filter((field) => !scope.rows.some((row) => scalarAt(row, field) !== undefined));
    if (absent.length > 0) {
      const names = absent.join(", ");
      return {
        ...base,
        state: "not-evaluated",
        reason: "field-missing",
        message: `The ${definition.resource} rows have no ${names} ${absent.length === 1 ? "field" : "fields"}, so this check was not evaluated.`,
        recovery: `Read ${definition.resource} again with ${names} included, then run the checks again.`,
        fields: absent,
      };
    }
  }

  const aggregate = groupedAggregate(scope.rows, definition.aggregate);
  if (aggregate.groups.length === 0) {
    return { ...base, state: "none", message: noneMessage(base.coverage), setApart: aggregate.missing };
  }

  const splits = definition.evidenceSplitField ? splitByField(definition, scope.rows, definition.evidenceSplitField) : undefined;
  const { measure: ranked, min } = definition.aggregate.threshold;
  const bucketMs = definition.aggregate.bucket ? definition.aggregate.bucket.minutes * 60_000 : 0;
  const findings = aggregate.groups.map((group): CheckFinding => {
    const split = splits?.get(groupIdentity(group.key, group.bucketStart));
    return {
      title: definition.title(group),
      key: Object.fromEntries(definition.aggregate.key.map((field, index) => [field, group.key[index] as ScalarValue])),
      bucket:
        group.bucketStart === null
          ? null
          : { from: group.bucketStart, to: new Date(Date.parse(group.bucketStart) + bucketMs).toISOString() },
      measure: { name: ranked, value: group.measures[ranked] ?? 0 },
      measures: group.measures,
      threshold: min,
      evidence: {
        ids: group.evidence.ids,
        total: group.evidence.total,
        ...(definition.evidenceSplitField && split
          ? { split: { field: definition.evidenceSplitField, values: split } }
          : {}),
      },
    };
  });
  return { ...base, state: "findings", findings, setApart: aggregate.missing };
}

/** Runs each check over the same rows. Unknown ids throw. */
export function runChecks(checks: readonly (CheckDefinition | string)[], input: CheckRunInput): CheckResult[] {
  return checks.map((check) => runCheck(check, input));
}

function coverageOf(definition: CheckDefinition, input: CheckRunInput, scope: TimeScope): CheckCoverage {
  const part = partForResource(definition.resource);
  return {
    organization: input.coverage.organization,
    service: part?.service ?? "",
    part: part?.id ?? "",
    resource: definition.resource,
    revision: input.coverage.revision,
    window: scope.window,
    askedWindow: definition.timeField ? (input.coverage.window ?? null) : null,
    rows: scope.rows.length,
    rowsRead: input.rows.length,
    capped: input.coverage.capped,
    interactiveOnly: definition.interactiveOnlyApplies ? (input.coverage.interactiveOnly ?? true) : null,
  };
}

interface TimeScope {
  readonly window: CheckWindow | null;
  /** Rows to evaluate. */
  readonly rows: readonly AggregateRow[];
  /** Why a capped read has no trustworthy lower bound; then nothing is evaluated. */
  readonly unbounded?: string;
}

/**
 * The window the rows cover and the rows to evaluate. Uncapped: the asked
 * window, or the rows' own first and last times. Capped: the cap may have cut
 * rows at the oldest timestamp read, so that timestamp's whole bucket is
 * dropped and coverage starts at the next bucket boundary; the asked window
 * is kept only when the oldest row read lies before it.
 */
function timeScope(definition: CheckDefinition, input: CheckRunInput): TimeScope {
  const field = definition.timeField;
  if (!field) return { window: null, rows: input.rows };
  let oldest = Number.POSITIVE_INFINITY;
  let newest = Number.NEGATIVE_INFINITY;
  for (const row of input.rows) {
    const time = timeAt(row, field);
    if (time === undefined) continue;
    if (time < oldest) oldest = time;
    if (time > newest) newest = time;
  }
  const hasTimes = Number.isFinite(oldest);
  const asked = input.coverage.window;
  const askedFrom = asked ? timeAt({ time: asked.from }, "time") : undefined;
  const askedTo = asked ? timeAt({ time: asked.to }, "time") : undefined;
  const askedUnreadable = asked !== undefined && (askedFrom === undefined || askedTo === undefined);
  // Timestamped rows outside the asked window are never evaluated, capped or
  // not, so a bucket that straddles the window start holds only rows inside it.
  // Rows without a readable time are kept so they are counted apart.
  const inAsked = (row: AggregateRow): boolean => {
    if (askedFrom === undefined || askedTo === undefined) return true;
    const time = timeAt(row, field);
    return time === undefined || (time >= askedFrom && time <= askedTo);
  };

  if (!input.coverage.capped) {
    if (askedUnreadable) throw new RangeError("The asked window needs a zoned ISO 8601 start and end.");
    if (asked) return { window: asked, rows: input.rows.filter(inAsked) };
    return {
      window: hasTimes ? { from: new Date(oldest).toISOString(), to: new Date(newest).toISOString() } : null,
      rows: input.rows,
    };
  }

  if (!hasTimes) {
    return { window: null, rows: [], unbounded: `no row read has a readable ${field}` };
  }
  if (askedUnreadable) {
    return { window: null, rows: [], unbounded: "the asked window has no readable start or end" };
  }
  // The cap cut only rows older than the asked window: it is fully covered.
  if (asked && askedFrom !== undefined && oldest < askedFrom) return { window: asked, rows: input.rows.filter(inAsked) };

  const bucketMs = definition.aggregate.bucket ? definition.aggregate.bucket.minutes * 60_000 : 1;
  const start = Math.floor(oldest / bucketMs) * bucketMs + bucketMs;
  const endExclusive = askedTo ?? newest + 1;
  if (start >= endExclusive) {
    return { window: null, rows: [], unbounded: "no complete bucket remains after the cut at its oldest row" };
  }
  return {
    window: { from: new Date(start).toISOString(), to: asked ? asked.to : new Date(newest).toISOString() },
    rows: input.rows.filter((row) => {
      const time = timeAt(row, field);
      return inAsked(row) && (time === undefined || time >= start);
    }),
  };
}

function noneMessage(coverage: CheckCoverage): string {
  if (!coverage.window) return `None in the ${coverage.rows} ${coverage.resource} rows read.`;
  const covered = `None in the covered window (${coverage.window.from} to ${coverage.window.to}).`;
  if (!coverage.capped) return covered;
  const asked = coverage.askedWindow;
  if (asked && asked.from === coverage.window.from) {
    return `${covered} The read was capped at ${coverage.rowsRead} rows; the cap cut only rows before the asked window.`;
  }
  return asked
    ? `${covered} The read was capped at ${coverage.rowsRead} rows, so the asked window (${asked.from} to ${asked.to}) is covered only from ${coverage.window.from}.`
    : `${covered} The read was capped at ${coverage.rowsRead} rows, so older rows were not read.`;
}

function groupIdentity(key: readonly ScalarValue[], bucketStart: string | null): string {
  return JSON.stringify([key.map((value) => `${typeof value}:${String(value)}`), bucketStart]);
}

const SPLIT_ROWS = "splitRows";

/**
 * Rows per value of `field` for each group, through the same primitive with
 * the field appended to the key, so split and finding count the same rows.
 */
function splitByField(
  definition: CheckDefinition,
  rows: readonly AggregateRow[],
  field: FieldPath,
): Map<string, EvidenceSplitEntry[]> {
  const { measures: _measures, threshold: _threshold, ...rest } = definition.aggregate;
  const split = groupedAggregate(rows, {
    ...rest,
    key: [...definition.aggregate.key, field],
    // Distinct measures stay so rows missing their field are set apart here too.
    measures: [{ name: SPLIT_ROWS, kind: "count" }, ...definition.aggregate.measures.filter((m) => m.kind === "distinct")],
    threshold: { measure: SPLIT_ROWS, min: 1 },
    evidenceLimit: 0,
  });
  const byGroup = new Map<string, EvidenceSplitEntry[]>();
  for (const group of split.groups) {
    const identity = groupIdentity(group.key.slice(0, -1), group.bucketStart);
    const entries = byGroup.get(identity) ?? [];
    entries.push({ value: group.key[group.key.length - 1] as ScalarValue, rows: group.measures[SPLIT_ROWS] ?? 0 });
    byGroup.set(identity, entries);
  }
  // Groups arrive ranked by rows descending, then key, so each list is too.
  return byGroup;
}
