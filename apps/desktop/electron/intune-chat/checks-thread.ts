import { Worker } from "node:worker_threads";

import { runCheck, type AggregateRow, type CheckAccess, type CheckCoverageInput, type CheckResult } from "@openadminos/checks";

import type { ProjectRowsInput } from "./row-projection.js";
import type { IntelligenceSqliteStore } from "./sqlite-store.js";

/**
 * The part of a Checks answer that reads rows (B8b): the store projection
 * and the checks over it. Main decides what to read, gates the checks and
 * sets the coverage; this reads and evaluates, in a worker thread so 100,000
 * rows never block the main process, or in process for tests. Both run
 * evaluateChecks, so their results are the same.
 */
export interface ChecksJob {
  projection: ProjectRowsInput;
  /** Built-in check ids, in answer order. */
  checks: string[];
  coverage: CheckCoverageInput;
  access: CheckAccess;
}

/** "expired": the answer's live rows were gone or expired when the worker read them. */
export type ChecksJobResult =
  | { kind: "evaluated"; rowCount: number; results: CheckResult[] }
  | { kind: "expired" };

/** Reads one projection: the store's projectRows, on the store's connection or the worker's own. */
export type RowProjector = (input: ProjectRowsInput) => Iterable<Record<string, unknown>> | undefined;

/** Evaluates one job: the projection drained synchronously, then each check. */
export function evaluateChecks(project: RowProjector, job: ChecksJob): ChecksJobResult {
  const iterator = project(job.projection);
  if (!iterator) return { kind: "expired" };
  const rows = [...iterator] as AggregateRow[];
  return { kind: "evaluated", rowCount: rows.length, results: job.checks.map((check) => runCheck(check, { rows, coverage: job.coverage, access: job.access })) };
}

export type ChecksEvaluator = (job: ChecksJob) => Promise<ChecksJobResult>;

/** The in-process evaluator over the caller's own store connection. */
export function inProcessChecks(store: IntelligenceSqliteStore): ChecksEvaluator {
  return async (job) => evaluateChecks((input) => store.projectRows(input), job);
}

/** What the worker posts back: a result, or why it failed. */
export type ChecksWorkerMessage = { ok: true; result: ChecksJobResult } | { ok: false; error: string };

// Built output is .js next to this file; tests run the .ts source through tsx, which the worker inherits.
const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./checks-worker.ts" : "./checks-worker.js", import.meta.url);

/**
 * Runs one job in a new worker thread that opens the database read-only.
 * The signal terminates the worker and rejects with its reason. A worker
 * that fails, or exits without a result, rejects with an Error that says so.
 */
export function checksInWorker(dbPath: string, job: ChecksJob, signal?: AbortSignal): Promise<ChecksJobResult> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { workerData: { dbPath, job } });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      finish();
    };
    const onAbort = () => settle(() => reject(signal!.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: ChecksWorkerMessage) => settle(() => (message.ok ? resolve(message.result) : reject(new Error(message.error)))));
    worker.once("error", (error) => settle(() => reject(error)));
    worker.once("exit", (code) => settle(() => reject(new Error(`The checks worker exited with code ${code} before it returned a result.`))));
  });
}

/** The worker evaluator for one answer: its jobs run one after another, each in its own worker. */
export function workerChecks(dbPath: string, signal?: AbortSignal): ChecksEvaluator {
  return (job) => checksInWorker(dbPath, job, signal);
}
