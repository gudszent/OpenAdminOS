import { estimateTokens } from "@openadminos/runtime";
import { modelSizeBillions } from "../../src/shared/model-fit.js";

import { conditionPhrase } from "./count-answer.js";
import type { GraphCacheQueryPredicate } from "./sqlite-store.js";

// TODO(ugur): module name. The plan proposes result-size.ts (tasks/chat-large-results-checks-plan.md, open question 1).

/**
 * When Chat only reports a cache result instead of handing its rows to the
 * model (SPEC "Large results, live sign-ins and follow-ups", decided
 * 2026-12-06). A large result reaches the model as metadata only, and code
 * writes the count, the covered window and the table. "Large" is decided in
 * this order:
 *
 * (a) the call does not cover the question (the existing coverage check):
 *     not large, the model path runs as today;
 * (b) the result is incomplete (capped log window, partial cache): large;
 * (c) the estimated tokens of the rows exceed the model's threshold: large;
 * (d) otherwise small, rows included as today.
 *
 * Rules (a) and (b) apply to every provider. Rule (c) applies to local
 * providers only, until a hosted threshold is measured.
 */

export interface ResultSizeClass {
  /** The largest parameter count, in billions, the class covers. */
  maxBillions: number;
  /**
   * The share of the provider-reported context window the rows of one result
   * may take. Unset means not measured: rule (c) is off for the class.
   */
  fraction?: number;
}

/**
 * Measured on the eval's list-size split ("which users are in the X
 * department" over 10, 25, 50, 100 and 200 rows): the fraction is the
 * estimated tokens of the rows of the largest size answered right in three of
 * three runs (all names, no invented rows, count stated), over the model's
 * context window.
 */
export const RESULT_SIZE_CLASSES: readonly ResultSizeClass[] = [
  // Measured 2026-12-06: Qwen3.5-4B Q4_K_M (unsloth GGUF) on the Llama app (llama.cpp 1.1.1), context
  // 65,536. 10, 25 and 50 rows right in 3 of 3 runs, 100 and 200 wrong in 3 of 3 (the model read one 50-row page).
  // The passing 50-row reads were estimated at 3,251 to 3,801 tokens, the failing ones at 5,802 and more:
  // 3,801 / 65,536 = 0.058. See tasks/chat-large-results-checks-plan.md, A2.
  { maxBillions: 5, fraction: 0.058 },
  // TODO(ugur): not measured; rule (c) stays off for these models until a list-size run sets a value.
  { maxBillions: 15 },
  // TODO(ugur): not measured, as above.
  { maxBillions: Number.POSITIVE_INFINITY },
];

/**
 * The row token budget for one result, or undefined when rule (c) does not
 * apply: a hosted provider, a model whose name gives no size, an unmeasured
 * class or a context window the provider does not report.
 */
export function resultRowTokenLimit(input: { providerIsLocal: boolean; model?: string; contextWindow?: number }): number | undefined {
  if (!input.providerIsLocal) return undefined;
  const window = input.contextWindow;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return undefined;
  const billions = modelSizeBillions(input.model);
  if (billions === undefined) return undefined;
  const fraction = RESULT_SIZE_CLASSES.find((entry) => billions <= entry.maxBillions)?.fraction;
  return fraction === undefined ? undefined : Math.floor(fraction * window);
}

/**
 * Estimated tokens of every matching row as the model would read them: the
 * rows at hand, scaled to the whole match when they are one page of it.
 */
export function estimateRowTokens(rows: readonly unknown[], total: number): number {
  if (!rows.length || total <= 0) return 0;
  const shown = estimateTokens(JSON.stringify(rows));
  return Math.ceil(shown * Math.max(1, total / rows.length));
}

export type ResultSize = { large: false } | { large: true; reason: "incomplete" | "size" };

/** Rules (a) to (d), in order. */
export function resultSize(input: { covered: boolean; complete: boolean; rowTokens: number; rowTokenLimit?: number }): ResultSize {
  if (!input.covered) return { large: false };
  if (!input.complete) return { large: true, reason: "incomplete" };
  if (input.rowTokenLimit !== undefined && input.rowTokens > input.rowTokenLimit) return { large: true, reason: "size" };
  return { large: false };
}

/** What the model may read of a large result: no row value. */
export interface LargeResultMetadata {
  rowCount: number;
  complete: boolean;
  coverage?: string;
  fieldNames: string[];
  queryDescription: string;
  /**
   * A grouped read: how many different values each grouped field has among
   * the counted rows. rowCount counts rows (sign-ins), never these values
   * (users): "9 failed sign-ins" are not "9 users".
   */
  distinctValues?: Record<string, number>;
}

/** The tool result the model sees for a large result. */
export function largeResultObservation(metadata: LargeResultMetadata, options: { /** False when no table of these rows is attached: the note must not say one is. */ table?: boolean } = {}): Record<string, unknown> {
  return {
    ...metadata,
    note: options.table === false
      ? "These rows are not in this prompt, and no table of them is shown to the admin. State rowCount and the coverage, do not name or describe rows, and do not say a table or list is attached."
      : "The host shows these rows to the admin in a table; they are not in this prompt. State rowCount and the coverage, and do not name or describe rows.",
    ...(metadata.distinctValues ? { distinctValuesNote: "rowCount counts rows, one per event, not the different values of a grouped field. distinctValues gives how many different values each grouped field has: a count of users, apps or addresses is that number, never rowCount." } : {}),
  };
}

/**
 * The code-written answer for a large result: the count, what the cache
 * covers and that the rows can be analysed on request. It holds no row
 * value, so conversation memory cannot carry one into a later turn. The table
 * itself travels in the message's table data.
 */
export function largeResultAnswer(input: { label: string; /** The read's filters, worded by conditionPhrase. */ filters: readonly GraphCacheQueryPredicate[]; metadata: LargeResultMetadata; /** Code-written lines after the count, such as rows the comparison left out. */ more?: readonly string[]; /** The rows were collected live for an earlier answer, not cached. */ collected?: boolean }): string {
  const { rowCount, coverage } = input.metadata;
  const count = rowCount.toLocaleString("en-US");
  const source = input.collected ? "collected" : "cached";
  const conditions = conditionPhrase(input.filters, { one: rowCount === 1 });
  const lines = [
    rowCount === 0
      ? conditions ? `None of the ${source} ${input.label} ${conditions}.` : `No ${input.label} are ${source}.`
      : conditions
        ? `${count} ${source} ${input.label} ${conditions}.`
        : `${count} ${input.label} are ${source}.`,
  ];
  lines.push(...(input.more ?? []));
  if (coverage) lines.push(coverage.replace(/\brefreshedAt\b/g, "the last refresh"));
  if (rowCount > 0) lines.push("These rows were not sent to the model. To have them analysed, ask for that separately.");
  return lines.join("\n\n");
}
