import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { checksForResource, type CheckAccess } from "@openadminos/checks";
import { deviceFixture } from "@openadminos/checks/fixtures/devices";
import { bucketEdgeSignIns, cappedSignIns, CAPPED_ASKED_WINDOW, LARGE_ROWS, largeSignIns, missingKeySignIns, normalSignIns, sharedIpSignIns } from "@openadminos/checks/fixtures/signins";

import { answerWithChecks, type ChecksRequest } from "./checks-answer.js";
import { checksInWorker, evaluateChecks, inProcessChecks, workerChecks, type ChecksJob } from "./checks-thread.js";
import { IntelligenceSqliteStore } from "./sqlite-store.js";

/**
 * B8b: Checks read and evaluated in a worker thread give the same answer
 * as in process, stop on abort, read only the asked organization's rows and
 * say a failure in Chat's words.
 */
const TENANT = "tenant-1";
const OTHER = "tenant-2";
const REFRESHED_AT = "2026-12-02T00:00:00.000Z";
const SIGN_IN_CHECKS = checksForResource("signIns").map((check) => check.id);
const SIGN_IN_FIELDS = [...new Set(checksForResource("signIns").flatMap((check) => [...check.requiredFields, ...(check.evidenceSplitField ? [check.evidenceSplitField] : [])]))];
const ACCESS: CheckAccess = { entraTier: "p1" };
const SIGN_INS: ChecksRequest[] = [{ resource: "signIns", source: { kind: "cache" } }];

async function withStore(run: (store: IntelligenceSqliteStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-checks-thread-"));
  const store = new IntelligenceSqliteStore(join(dir, "intelligence.sqlite"));
  try {
    await run(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function seed(store: IntelligenceSqliteStore, resource: "signIns" | "managedDevices", rows: unknown[], extra: { tenantId?: string; pageLimitReached?: boolean; refreshedAt?: string } = {}): void {
  store.replaceGraphResources({ tenantId: extra.tenantId ?? TENANT, resource, label: resource, scopeSet: [], refreshedAt: extra.refreshedAt ?? REFRESHED_AT, rows, ...(extra.pageLimitReached ? { pageLimitReached: true } : {}) });
}

/** The answer without its per-call trace ids and times. */
function comparable(answer: Awaited<ReturnType<typeof answerWithChecks>>) {
  return JSON.stringify({ ...answer, trace: answer.trace.map(({ id: _id, createdAt: _created, completedAt: _completed, ...rest }) => rest) });
}

function seedAnswer(store: IntelligenceSqliteStore, tenantId: string, conversationId: string, messageId: string, rows: unknown[]): void {
  const now = new Date().toISOString();
  store.createConversation({ id: conversationId, title: "Checks", tenantId, now });
  store.appendChatAnswerRows({
    conversationId, messageId, tenantId, resource: "signIns", collectedAt: now, rows,
    record: { askedInterval: { start: "2026-11-25T00:00:00.000Z", end: REFRESHED_AT }, coveredInterval: { start: "2026-11-25T00:00:00.000Z", end: REFRESHED_AT }, knownRetentionDays: 30, stopReason: null, interactiveOnly: true },
  });
}

describe("Checks in a worker thread (B8b)", () => {
  const fixtures: [string, "signIns" | "managedDevices", () => unknown[], { pageLimitReached?: boolean; refreshedAt?: string }?][] = [
    ["normal", "signIns", normalSignIns],
    ["shared IP", "signIns", sharedIpSignIns],
    ["missing keys", "signIns", missingKeySignIns],
    ["no ipAddress field", "signIns", () => normalSignIns().map(({ ipAddress: _ip, ...rest }) => rest)],
    [`${LARGE_ROWS} rows`, "signIns", largeSignIns],
    ["bucket edges", "signIns", bucketEdgeSignIns],
    ["cap-truncated window", "signIns", cappedSignIns, { pageLimitReached: true, refreshedAt: CAPPED_ASKED_WINDOW.to }],
    ["devices", "managedDevices", deviceFixture],
  ];
  for (const [label, resource, rows, extra] of fixtures) {
    it(`parity with the in-process path: ${label}`, async () => {
      await withStore(async (store) => {
        seed(store, resource, rows(), extra);
        const base = { store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: [{ resource, source: { kind: "cache" } }] as ChecksRequest[], timestampLocale: { locale: "en-GB", timeZone: "Asia/Kathmandu" } };
        const inProcess = await answerWithChecks({ ...base, evaluate: inProcessChecks(store) });
        const worker = await answerWithChecks({ ...base, evaluate: workerChecks(store.path) });
        assert.equal(comparable(worker), comparable(inProcess));
        assert.ok(worker.results.length > 0 && worker.results.every((result) => result.coverage.organization === TENANT));
      });
    });
  }

  it("parity on an answer's live rows (chat_answer_rows), and only that organization's and conversation's", async () => {
    await withStore(async (store) => {
      seedAnswer(store, TENANT, "chat-1", "msg-1", largeSignIns());
      seedAnswer(store, OTHER, "chat-2", "msg-2", normalSignIns());
      const job = (tenantId: string, conversationId: string): ChecksJob => ({
        projection: { source: { kind: "answer", tenantId, conversationId, messageId: "msg-1" }, fields: SIGN_IN_FIELDS },
        checks: SIGN_IN_CHECKS, coverage: { organization: tenantId, revision: "r", capped: false }, access: ACCESS,
      });
      const worker = await checksInWorker(store.path, job(TENANT, "chat-1"));
      assert.equal(JSON.stringify(worker), JSON.stringify(evaluateChecks((input) => store.projectRows(input), job(TENANT, "chat-1"))));
      assert.equal(worker.kind === "evaluated" ? worker.rowCount : -1, LARGE_ROWS);
      // Another organization's or conversation's rows are not read: the worker finds none, as the store does.
      assert.deepEqual(await checksInWorker(store.path, job(OTHER, "chat-1")), { kind: "expired" });
      assert.deepEqual(await checksInWorker(store.path, job(TENANT, "chat-2")), { kind: "expired" });
    });
  });

  it("reads only the asked organization's cache", async () => {
    await withStore(async (store) => {
      seed(store, "signIns", largeSignIns());
      seed(store, "signIns", normalSignIns(), { tenantId: OTHER });
      const job: ChecksJob = { projection: { source: { kind: "cache", tenantId: OTHER, resource: "signIns" }, fields: SIGN_IN_FIELDS }, checks: SIGN_IN_CHECKS, coverage: { organization: OTHER, revision: "r", capped: false }, access: ACCESS };
      const result = await checksInWorker(store.path, job);
      assert.equal(result.kind === "evaluated" ? result.rowCount : -1, normalSignIns().length);
      assert.equal(JSON.stringify(result), JSON.stringify(evaluateChecks((input) => store.projectRows(input), job)));
    });
  });

  it("stops on abort: the worker is ended and the answer rejects with the stop's reason", async () => {
    await withStore(async (store) => {
      seed(store, "signIns", largeSignIns());
      const controller = new AbortController();
      const stop = new Error("Stopped by user.");
      const started = performance.now();
      const answer = answerWithChecks({ store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: SIGN_INS, evaluate: workerChecks(store.path, controller.signal), signal: controller.signal });
      setImmediate(() => controller.abort(stop));
      await assert.rejects(answer, (error) => error === stop);
      assert.ok(performance.now() - started < 1_000, "the stop does not wait for the checks");
      // Already stopped: no worker starts.
      await assert.rejects(checksInWorker(store.path, { projection: { source: { kind: "cache", tenantId: TENANT, resource: "signIns" }, fields: SIGN_IN_FIELDS }, checks: SIGN_IN_CHECKS, coverage: { organization: TENANT, revision: "r", capped: false }, access: ACCESS }, controller.signal), (error) => error === stop);
    });
  });

  it("says a worker failure in Chat's words, with what to do, and evaluates nothing", async () => {
    await withStore(async (store) => {
      seed(store, "signIns", normalSignIns());
      const answer = await answerWithChecks({ store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: SIGN_INS, evaluate: workerChecks(join(tmpdir(), "openadminos-checks-thread-missing", "none.sqlite")) });
      assert.match(answer.content, /^The checks on Sign-in logs could not run: unable to open database file\. Nothing was evaluated\. Ask again; if it fails again, restart OpenAdminOS and ask again\.$/);
      assert.deepEqual([answer.results, answer.tables, answer.trace], [[], [], []]);
    });
  });

  it("shows no result when the cache was refreshed while the checks ran", async () => {
    await withStore(async (store) => {
      seed(store, "signIns", normalSignIns());
      const evaluate = async (job: ChecksJob) => {
        const result = evaluateChecks((input) => store.projectRows(input), job);
        seed(store, "signIns", sharedIpSignIns());
        return result;
      };
      const answer = await answerWithChecks({ store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: SIGN_INS, evaluate });
      assert.equal(answer.content, "Sign-in logs changed while the checks ran (refreshed, cleared or expired), so no result is shown. Ask again to run the checks on the rows as they are now.");
      assert.deepEqual(answer.results, []);
    });
  });

  it("an empty refreshed cache cleared while the checks ran is a change, not the same rows (Astra B8b-2)", async () => {
    await withStore(async (store) => {
      seed(store, "signIns", []);
      const evaluate = async (job: ChecksJob) => {
        const result = evaluateChecks((input) => store.projectRows(input), job);
        store.clearGraphCache(TENANT);
        return result;
      };
      const answer = await answerWithChecks({ store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: SIGN_INS, evaluate });
      assert.match(answer.content, /^Sign-in logs changed while the checks ran/);
      // Unchanged, the same empty cache is checked as before.
      seed(store, "signIns", []);
      const unchanged = await answerWithChecks({ store, tenantId: TENANT, conversationId: "none", access: ACCESS, requests: SIGN_INS, evaluate: inProcessChecks(store) });
      assert.doesNotMatch(unchanged.content, /changed while/);
    });
  });

  it("an answer's rows that expire while the checks run say it changed, not a result (Astra B8b-2)", async () => {
    await withStore(async (store) => {
      seedAnswer(store, TENANT, "chat-1", "msg-1", normalSignIns());
      const live = { conversationId: "chat-1", messageId: "msg-1", collectedAt: REFRESHED_AT, coverage: "Collected live.", exact: true };
      const request = { resource: "signIns", source: { kind: "live-list", context: { version: 2, tenantId: TENANT, question: "q", resource: "signIns", filters: [], label: "sign-ins", total: 0, ids: [], revision: {}, live, computedAt: REFRESHED_AT } } } as unknown as ChecksRequest;
      const evaluate = async (job: ChecksJob) => {
        store.resetChatAnswerRows({ tenantId: TENANT, conversationId: "chat-1", messageId: "msg-1" });
        return evaluateChecks((input) => store.projectRows(input), job);
      };
      const answer = await answerWithChecks({ store, tenantId: TENANT, conversationId: "chat-1", access: ACCESS, requests: [request], evaluate });
      assert.equal(answer.content, "Sign-in logs changed while the checks ran (refreshed, cleared or expired), so no result is shown. Ask again to run the checks on the rows as they are now.");
      assert.deepEqual(answer.results, []);
    });
  });
});
