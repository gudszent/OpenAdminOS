// The one Checks primitive: a grouped aggregate over plain rows. Pure and
// synchronous, so every consumer (Chat, `run-checks`) gets the same result
// for the same rows. See docs/SPEC.md, "Checks".

/** Dot-separated path into a row, for example `status.errorCode`. */
export type FieldPath = string;

export type ScalarValue = string | number | boolean;

export type AggregatePredicate =
  | { readonly field: FieldPath; readonly op: "eq"; readonly value: ScalarValue }
  | { readonly field: FieldPath; readonly op: "ne"; readonly value: ScalarValue }
  | { readonly field: FieldPath; readonly op: "in"; readonly values: readonly ScalarValue[] };

export interface AggregateTimeBucket {
  /**
   * Field holding an ISO 8601 timestamp with Z or a numeric offset, or epoch
   * milliseconds. Anything else counts as missing.
   */
  readonly field: FieldPath;
  /** Bucket width; buckets are floored in UTC from the Unix epoch. */
  readonly minutes: number;
}

export type AggregateMeasure =
  | { readonly name: string; readonly kind: "count" }
  | { readonly name: string; readonly kind: "distinct"; readonly field: FieldPath };

export interface AggregateThreshold {
  /** Name of one of the spec's measures. */
  readonly measure: string;
  /** A group is returned when the measure is at least this value. */
  readonly min: number;
}

export interface GroupedAggregateSpec {
  readonly key: readonly FieldPath[];
  readonly where?: AggregatePredicate;
  readonly bucket?: AggregateTimeBucket;
  readonly measures: readonly AggregateMeasure[];
  readonly threshold: AggregateThreshold;
  /** Field that identifies a row in evidence. Default `id`. */
  readonly idField?: FieldPath;
  /** Most evidence ids kept per group. Default 20. */
  readonly evidenceLimit?: number;
}

export type AggregateRow = Readonly<Record<string, unknown>>;

export interface AggregateEvidence {
  /** The group's smallest distinct row ids in code-unit order, at most `evidenceLimit`. */
  readonly ids: string[];
  /** Every row in the group, including rows without an id. */
  readonly total: number;
}

export interface AggregateGroup {
  readonly key: ScalarValue[];
  /** ISO start of the UTC bucket, or null when the spec has no bucket. */
  readonly bucketStart: string | null;
  readonly measures: Record<string, number>;
  readonly evidence: AggregateEvidence;
}

export interface MissingFieldCount {
  readonly field: FieldPath;
  readonly rows: number;
}

export interface GroupedAggregateResult {
  /** Groups that meet the threshold: measure descending, then key, then bucket. */
  readonly groups: AggregateGroup[];
  readonly rowCount: number;
  /** Rows that passed the predicate and had every required field. */
  readonly groupedRows: number;
  /** Rows set apart per missing field; a row can count under several fields. */
  readonly missing: MissingFieldCount[];
  /** Rows set apart because at least one required field was missing. */
  readonly rowsMissingFields: number;
}

const DEFAULT_ID_FIELD = "id";
const DEFAULT_EVIDENCE_LIMIT = 20;

export function groupedAggregate(
  rows: readonly AggregateRow[],
  spec: GroupedAggregateSpec,
): GroupedAggregateResult {
  validateSpec(spec);
  const idField = spec.idField ?? DEFAULT_ID_FIELD;
  const evidenceLimit = spec.evidenceLimit ?? DEFAULT_EVIDENCE_LIMIT;
  const bucketMs = spec.bucket ? spec.bucket.minutes * 60_000 : 0;

  interface Accumulator {
    key: ScalarValue[];
    bucketStartMs: number | null;
    count: number;
    distinct: Map<string, Set<string>>;
    ids: string[];
  }
  const groups = new Map<string, Accumulator>();
  const missing = new Map<FieldPath, number>();
  let groupedRows = 0;
  let rowsMissingFields = 0;

  for (const row of rows) {
    if (spec.where) {
      const value = scalarAt(row, spec.where.field);
      if (value === undefined) {
        // An unknown predicate value is neither a match nor a non-match.
        missing.set(spec.where.field, (missing.get(spec.where.field) ?? 0) + 1);
        rowsMissingFields += 1;
        continue;
      }
      if (!matches(spec.where, value)) continue;
    }

    const missingHere: FieldPath[] = [];
    const key: ScalarValue[] = [];
    for (const field of spec.key) {
      const value = scalarAt(row, field);
      if (value === undefined) missingHere.push(field);
      else key.push(value);
    }
    let bucketStartMs: number | null = null;
    if (spec.bucket) {
      const time = timeAt(row, spec.bucket.field);
      const start = time === undefined ? undefined : Math.floor(time / bucketMs) * bucketMs;
      if (start === undefined || !isRepresentableTime(start)) missingHere.push(spec.bucket.field);
      else bucketStartMs = start;
    }
    const distinctValues = new Map<string, string>();
    for (const measure of spec.measures) {
      if (measure.kind !== "distinct") continue;
      const value = scalarAt(row, measure.field);
      if (value === undefined) {
        if (!missingHere.includes(measure.field)) missingHere.push(measure.field);
      } else {
        distinctValues.set(measure.name, scalarIdentity(value));
      }
    }
    if (missingHere.length > 0) {
      for (const field of new Set(missingHere)) missing.set(field, (missing.get(field) ?? 0) + 1);
      rowsMissingFields += 1;
      continue;
    }

    const groupId = JSON.stringify([key.map(scalarIdentity), bucketStartMs]);
    let group = groups.get(groupId);
    if (!group) {
      group = { key, bucketStartMs, count: 0, distinct: new Map(), ids: [] };
      groups.set(groupId, group);
    }
    group.count += 1;
    for (const [name, identity] of distinctValues) {
      let seen = group.distinct.get(name);
      if (!seen) {
        seen = new Set();
        group.distinct.set(name, seen);
      }
      seen.add(identity);
    }
    const id = scalarAt(row, idField);
    if (id !== undefined) keepSmallestIds(group.ids, String(id), evidenceLimit);
    groupedRows += 1;
  }

  const kept: { group: Accumulator; measures: Record<string, number> }[] = [];
  for (const group of groups.values()) {
    // Object.fromEntries defines own data properties, so a measure named
    // "__proto__" is a plain number and never touches the prototype.
    const measures: Record<string, number> = Object.fromEntries(
      spec.measures.map((measure) => [
        measure.name,
        measure.kind === "count" ? group.count : (group.distinct.get(measure.name)?.size ?? 0),
      ]),
    );
    if ((measures[spec.threshold.measure] ?? 0) < spec.threshold.min) continue;
    kept.push({ group, measures });
  }

  const ranked = spec.threshold.measure;
  kept.sort(
    (a, b) =>
      (b.measures[ranked] ?? 0) - (a.measures[ranked] ?? 0) ||
      compareKeys(a.group.key, b.group.key) ||
      (a.group.bucketStartMs ?? 0) - (b.group.bucketStartMs ?? 0),
  );

  return {
    groups: kept.map(({ group, measures }) => ({
      key: group.key,
      bucketStart: group.bucketStartMs === null ? null : new Date(group.bucketStartMs).toISOString(),
      measures,
      evidence: { ids: group.ids, total: group.count },
    })),
    rowCount: rows.length,
    groupedRows,
    missing: [...missing.entries()]
      .map(([field, count]) => ({ field, rows: count }))
      .sort((a, b) => compareText(a.field, b.field)),
    rowsMissingFields,
  };
}

function validateSpec(spec: GroupedAggregateSpec): void {
  if (spec.measures.length === 0) throw new RangeError("A grouped aggregate needs at least one measure.");
  const names = new Set<string>();
  for (const measure of spec.measures) {
    if (names.has(measure.name)) throw new RangeError(`Measure "${measure.name}" is declared twice.`);
    names.add(measure.name);
  }
  if (!names.has(spec.threshold.measure)) {
    throw new RangeError(`Threshold measure "${spec.threshold.measure}" is not one of the measures.`);
  }
  if (!Number.isFinite(spec.threshold.min)) throw new RangeError("Threshold minimum must be a finite number.");
  if (spec.bucket && !(Number.isInteger(spec.bucket.minutes) && spec.bucket.minutes > 0)) {
    throw new RangeError("Bucket minutes must be a positive integer.");
  }
  if (
    spec.evidenceLimit !== undefined &&
    !(Number.isInteger(spec.evidenceLimit) && spec.evidenceLimit >= 0)
  ) {
    throw new RangeError("Evidence limit must be a non-negative integer.");
  }
}

function matches(predicate: AggregatePredicate, value: ScalarValue): boolean {
  switch (predicate.op) {
    case "eq":
      return value === predicate.value;
    case "ne":
      return value !== predicate.value;
    case "in":
      return predicate.values.includes(value);
  }
}

/** The scalar at a path, or undefined when it is absent, null, empty or not a scalar. */
export function scalarAt(row: AggregateRow, path: FieldPath): ScalarValue | undefined {
  let current: unknown = row;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  if (typeof current === "string") return current === "" ? undefined : current;
  if (typeof current === "number") return Number.isFinite(current) ? current : undefined;
  if (typeof current === "boolean") return current;
  return undefined;
}

// ISO 8601 with an explicit zone only, so no timestamp is read in local time.
const ZONED_ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_TIME_MS = 8.64e15;

function isRepresentableTime(ms: number): boolean {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS;
}

/** Epoch milliseconds from a zoned ISO string or a number, or undefined. */
export function timeAt(row: AggregateRow, path: FieldPath): number | undefined {
  const value = scalarAt(row, path);
  let ms = Number.NaN;
  if (typeof value === "string" && ZONED_ISO_TIME.test(value)) ms = Date.parse(value);
  else if (typeof value === "number") ms = value;
  return isRepresentableTime(ms) ? ms : undefined;
}

/** Keeps the `limit` smallest distinct ids in code-unit order, so input order does not matter. */
function keepSmallestIds(ids: string[], id: string, limit: number): void {
  if (limit === 0 || ids.includes(id)) return;
  if (ids.length >= limit) {
    if (compareText(id, ids[ids.length - 1] as string) >= 0) return;
    ids.pop();
  }
  let index = ids.length;
  while (index > 0 && compareText(ids[index - 1] as string, id) > 0) index -= 1;
  ids.splice(index, 0, id);
}

// Type-tagged so that 1 and "1" stay different values.
function scalarIdentity(value: ScalarValue): string {
  return `${typeof value}:${String(value)}`;
}

const TYPE_ORDER = { boolean: 0, number: 1, string: 2 } as const;

function compareScalars(a: ScalarValue, b: ScalarValue): number {
  const byType =
    TYPE_ORDER[typeof a as keyof typeof TYPE_ORDER] - TYPE_ORDER[typeof b as keyof typeof TYPE_ORDER];
  if (byType !== 0) return byType;
  if (typeof a === "string" && typeof b === "string") return compareText(a, b);
  return Number(a) - Number(b);
}

function compareKeys(a: readonly ScalarValue[], b: readonly ScalarValue[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = compareScalars(a[index] as ScalarValue, b[index] as ScalarValue);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

// Code-unit order, not locale order, so the result is the same on every machine.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
