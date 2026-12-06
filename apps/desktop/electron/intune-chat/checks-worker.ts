// Worker thread entry for Checks (checks-thread.ts): opens the database
// read-only, evaluates one job and posts the results. It loads only
// row-projection.ts and @openadminos/checks, not the store and its
// dependencies, to keep its start time and memory small. No write, no network.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { evaluateChecks, type ChecksJob, type ChecksWorkerMessage } from "./checks-thread.js";
import { projectRows } from "./row-projection.js";

const { dbPath, job } = workerData as { dbPath: string; job: ChecksJob };
let db: DatabaseSync | undefined;
let message: ChecksWorkerMessage;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
  // The app writes this database over its own connection; wait for a write as the store does.
  db.exec("PRAGMA busy_timeout = 5000;");
  const open = db;
  message = { ok: true, result: evaluateChecks((input) => projectRows(open, input), job) };
} catch (error) {
  message = { ok: false, error: error instanceof Error ? error.message : String(error) };
} finally {
  db?.close();
}
parentPort!.postMessage(message);
