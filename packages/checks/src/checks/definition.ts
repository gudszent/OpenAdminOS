import type { GraphCacheResourceKind } from "@openadminos/agent-sdk";
import type { AggregateGroup, FieldPath, GroupedAggregateSpec } from "../aggregate.js";

/**
 * A built-in check: one grouped aggregate over the rows of one cache resource,
 * with a fixed documented threshold. Gating is derived from the resource (see
 * gating.ts), so a definition carries no scope list.
 */
export interface CheckDefinition {
  readonly id: string;
  /** Bumped whenever the rule, threshold or output shape changes. */
  readonly version: number;
  /** Factual name with the threshold, for headings where no finding exists. */
  readonly name: string;
  readonly resource: GraphCacheResourceKind;
  /**
   * Graph path the resource is read from. Only used to look up the licence the
   * endpoint needs; the check never fetches.
   */
  readonly graphPath: string;
  /** Every field the rule reads. A field absent from all rows means not evaluated. */
  readonly requiredFields: readonly FieldPath[];
  /** Time field that bounds a log window; absent for inventory resources. */
  readonly timeField?: FieldPath;
  /** True when the resource can hold interactive sign-ins only. */
  readonly interactiveOnlyApplies: boolean;
  /** Field whose values are split per finding in the evidence. */
  readonly evidenceSplitField?: FieldPath;
  readonly aggregate: GroupedAggregateSpec;
  /** Plain factual title of one finding. Code-written; never model text. */
  readonly title: (group: AggregateGroup) => string;
}

export function measureOf(group: AggregateGroup, name: string): number {
  return group.measures[name] ?? 0;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
