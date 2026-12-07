import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { GraphAccessDeniedError, providerCatalog, type ChatDataTable, type GraphRequestInput, type ProviderId, type RunGraphApi, type TenantRecord } from "@openadminos/agent-sdk";

import { AppStateStore } from "../state.js";
import { liveCountAnswer, liveCoverageText, liveDay, liveTime } from "./count-answer.js";
import { collectSignIns, knownSignInRetentionDays, liveCollectionErrorCopy, LiveCollectionStop, type CollectSignInsInput, type LiveSignInCollection } from "./log-collection.js";
import { GRAPH_CACHE_RESOURCES } from "./planner.js";
import { ReportPacer } from "./report-pacer.js";
import { IntelligenceSqliteStore, type ChatAnswerCollectionRecord } from "./sqlite-store.js";
import { readChatResultContext } from "./structured-question.js";
import { executeIntuneChatTool, liveSignInResult, type IntuneChatToolContext } from "./tools.js";
import { runAgenticChat } from "./agentic-loop.js";
import { largeResultObservation } from "./result-size.js";
import { liveCollectionProgressText, liveCollectionThrottleText, liveCollectionWaitText } from "./chat-steps.js";
import { createGraphAdapter } from "@openadminos/runtime";
import type { LiveCollectionWait } from "./log-collection.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** `count` sign-ins spread evenly over `days` before `now`, newest first; every fifth failed. */
function signIns(count: number, days: number, now = NOW, sentinel?: (index: number) => boolean): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    id: `signin-${index}`,
    createdDateTime: new Date(now - Math.floor(((index + 0.5) * days * DAY) / count)).toISOString().replace(/\.\d{3}Z$/, "Z"),
    userPrincipalName: sentinel?.(index) ? `SENTINEL-A5-${index}@example.invalid` : `user${index % 50}@contoso.example`,
    userDisplayName: sentinel?.(index) ? `SENTINEL-A5-${index}` : `User ${index % 50}`,
    appDisplayName: sentinel?.(index) ? `SENTINEL-A5-APP-${index}` : `App ${index}`,
    isInteractive: true,
    status: { errorCode: index % 5 === 0 ? 50126 : 0 },
  }));
}

/**
 * A Graph that answers sign-in reads the way /beta/auditLogs/signIns does:
 * a createdDateTime ge/le range, newest first, at most 1,000 rows a page,
 * @odata.nextLink to continue.
 */
function fakeGraph(rows: Array<Record<string, unknown>>, hooks: { before?: (request: GraphRequestInput, call: number) => Promise<void> | void; pageSize?: number; nextLinkBase?: string } = {}): RunGraphApi & { requests: GraphRequestInput[] } {
  const requests: GraphRequestInput[] = [];
  return {
    requests,
    listManagedDevices: async () => [],
    retireManagedDevice: async () => { throw new Error("no writes"); },
    async request(request: GraphRequestInput) {
      requests.push(request);
      await hooks.before?.(request, requests.length);
      if (request.path !== "/auditLogs/signIns") return { value: [] };
      const filter = request.query?.$filter ?? "";
      const ge = /createdDateTime ge (\S+)/.exec(filter)?.[1];
      const le = /createdDateTime le (\S+)/.exec(filter)?.[1];
      const matching = rows
        .filter((row) => (!ge || Date.parse(String(row.createdDateTime)) >= Date.parse(ge)) && (!le || Date.parse(String(row.createdDateTime)) <= Date.parse(le)))
        .sort((a, b) => Date.parse(String(b.createdDateTime)) - Date.parse(String(a.createdDateTime)));
      const offset = Number(request.query?.$skiptoken ?? 0);
      // Graph may return fewer rows than $top; pageSize models that.
      const top = hooks.pageSize ?? Number(request.query?.$top ?? 1000);
      const page = matching.slice(offset, offset + top);
      const more = offset + top < matching.length;
      return {
        value: page,
        ...(more ? { "@odata.nextLink": `${hooks.nextLinkBase ?? "https://graph.microsoft.com/beta"}/auditLogs/signIns?$filter=${encodeURIComponent(filter)}&$top=${top}&$orderby=createdDateTime%20desc&$skiptoken=${offset + top}` } : {}),
      };
    },
  };
}

/** A collection into a real store, as Chat runs it for one answer. */
async function withStore(run: (store: IntelligenceSqliteStore, collect: (input: Omit<CollectSignInsInput, "write"> & Partial<Pick<CollectSignInsInput, "write">>) => Promise<LiveSignInCollection>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "openadminos-live-sign-ins-"));
  const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
  try {
    store.createConversation({ id: "chat_1", title: "Sign-ins", tenantId: "tenant-1", now: iso(NOW) });
    const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
    await run(store, async (input) => {
      const { errorDetail: _raw, ...result } = await collectSignIns({ write: (rows, record) => { store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt: iso(NOW) }); }, discard: () => store.resetChatAnswerRows(scope), ...input });
      return { ...scope, collectedAt: iso(NOW), ...result };
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const thirtyDays = { start: iso(NOW - 30 * DAY), end: iso(NOW) };

describe("live sign-in collection", () => {
  it("collects 15,000 rows in one newest-first query paged through nextLink, contiguous, exact and complete, without writing the cache", async () => {
    await withStore(async (store, collect) => {
      // 1,500 a day over the last 10 days, so a day takes two pages.
      const graph = fakeGraph(signIns(15_000, 10));
      const progress: string[] = [];
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, onProgress: (step) => progress.push(liveCollectionProgressText(step)) });
      assert.equal(collection.record.stopReason, null);
      assert.equal(collection.rowCount, 15_000);
      assert.deepEqual(collection.record.coveredInterval, { start: thirtyDays.start, end: thirtyDays.end });
      assert.equal(collection.record.interactiveOnly, true);
      // One query over the whole 30 days, then its nextLink pages: 15 pages of 1,000, every request with $top 1000.
      const first = graph.requests.filter((request) => !request.query?.$skiptoken);
      assert.equal(first.length, 1);
      assert.deepEqual(/ge (\S+) and createdDateTime le (\S+)/.exec(first[0]!.query!.$filter!)!.slice(1).map(Date.parse), [NOW - 30 * DAY, NOW]);
      assert.equal(graph.requests.length, 15);
      for (const request of graph.requests) {
        assert.equal(request.query?.$top, "1000");
        assert.equal(request.query?.$orderby, "createdDateTime desc");
        assert.equal(request.query?.$count, undefined);
      }
      assert.match(progress.at(-1)!, /^Collecting sign-ins: 15,000 entries back to 26 Nov$/);
      const counted = store.countChatAnswerRows({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" });
      assert.equal(counted?.total, 15_000);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 15_000);
      assert.equal(store.getLocalDataSummary().graphRowCount, 0, "the cache tables are untouched");
      const failed = store.countChatAnswerRows({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1", filters: [{ field: "status.errorCode", op: "neq", value: 0 }] })!.total;
      assert.equal(failed, 3_000);
      assert.equal(liveCountAnswer({ collection, filters: [{ field: "status.errorCode", op: "neq", value: 0 }], total: failed, span: collection.record.coveredInterval, exact: true }).split("\n\n").slice(0, 2).join("\n\n"), "3,000 interactive sign-ins from 6 Nov to 6 Dec 12:00 UTC failed.\n\nInteractive sign-ins collected live from 6 Nov to 6 Dec. Graph returned no entries older than 26 Nov.");
    });
  });

  it("stops at the row budget with a partial result: covered window, stop reason, never exact or the asked total", async () => {
    await withStore(async (store, collect) => {
      const collection = await collect({ graph: fakeGraph(signIns(15_000, 30)), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, rowLimit: 2_500 });
      assert.equal(collection.record.stopReason, "row-budget");
      assert.equal(collection.rowCount, 2_500);
      assert.equal(store.countChatAnswerRows({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" })?.total, 2_500);
      // Contiguous from the newest entry back to just after the oldest kept one, which the budget cut.
      assert.equal(collection.record.coveredInterval?.end, thirtyDays.end);
      assert.equal(collection.record.coveredInterval?.start, iso(Date.parse(collection.oldestEntry!) + 1));
      assert.ok(Date.parse(collection.oldestEntry!) >= NOW - 5 * DAY);
      const answer = liveCountAnswer({ collection, total: 2_500, span: collection.record.coveredInterval, exact: false });
      assert.match(answer, /^At least 2,500 interactive sign-ins from 1 Dec to 6 Dec 12:00 UTC\.\n\nInteractive sign-ins collected live from 1 Dec to 6 Dec\. Collection stopped at the 100,000-entry budget; earlier entries were not collected\./);
    });
  });

  it("stops at the 5-minute limit, pacer waits included", async () => {
    await withStore(async (_store, collect) => {
      let clock = NOW;
      const graph = fakeGraph(signIns(10_000, 30), { before: () => { clock += 70_000; } });
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => clock });
      assert.equal(collection.record.stopReason, "time-budget");
      assert.equal(graph.requests.length, 5);
      assert.match(liveCoverageText(collection, { exact: false }), /Collection stopped at the 5-minute limit; earlier entries were not collected\./);
    });
  });

  it("on a 429 says Microsoft is limiting requests, waits through the shared pacer, then resumes", async () => {
    await withStore(async (_store, collect) => {
      let clock = NOW;
      const pacerClock = { now: () => clock, sleep: async (ms: number) => { clock += ms; } };
      const throttled: string[] = [];
      const pacing = new ReportPacer(pacerClock).pacing(({ retryAfterMs }) => throttled.push(liveCollectionThrottleText(retryAfterMs)));
      // The adapter's part: pace the attempt, report the 429 with its Retry-After, pace the retry.
      const graph = fakeGraph(signIns(1_500, 30), {
        before: async (request, call) => {
          await request.pacing!.beforeAttempt(request.signal);
          if (call === 2) {
            request.pacing!.onThrottled(30_000);
            await request.pacing!.beforeAttempt(request.signal);
          }
        },
      });
      const collection = await collect({ graph, pacing, asked: thirtyDays, knownRetentionDays: 30, now: () => clock });
      assert.deepEqual(throttled, ["Microsoft is limiting requests; waiting 30 s"]);
      assert.equal(collection.record.stopReason, null);
      assert.equal(collection.rowCount, 1_500);
    });
  });

  it("says while a page is slow, and on each timeout that Graph is retrying, then collects the page", async () => {
    await withStore(async (_store, collect) => {
      const waits: string[] = [];
      let fetches = 0;
      const timeout = Object.assign(new Error("aborted"), { name: "AbortError" });
      // The real adapter: the first two attempts time out, the third answers after the slow notice.
      const graph = createGraphAdapter({
        tokenProvider: async () => "t",
        retryBackoffMs: 0,
        fetchImpl: (async () => {
          fetches += 1;
          if (fetches <= 2) throw timeout;
          await new Promise((resolve) => setTimeout(resolve, 50));
          return new Response(JSON.stringify({ value: signIns(3, 30) }), { status: 200 });
        }) as typeof fetch,
      });
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, slowRequestMs: 20, onWait: (wait) => waits.push(liveCollectionWaitText(wait)) });
      assert.deepEqual(waits, [
        "Microsoft Graph is slow to respond; retrying (attempt 2 of 4)",
        "Microsoft Graph is slow to respond; retrying (attempt 3 of 4)",
      ]);
      assert.equal(collection.record.stopReason, null);
      assert.equal(collection.rowCount, 3);
    });
    await withStore(async (_store, collect) => {
      const waits: LiveCollectionWait[] = [];
      const graph = fakeGraph(signIns(3, 30), { before: () => new Promise((resolve) => setTimeout(resolve, 50)) });
      await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, slowRequestMs: 20, onWait: (wait) => waits.push(wait) });
      assert.deepEqual(waits.map(liveCollectionWaitText), ["Microsoft Graph is slow to respond; still waiting"]);
    });
  });

  it("after the last timed-out attempt ends in the designed timeout state with its recovery", async () => {
    await withStore(async (_store, collect) => {
      const waits: string[] = [];
      let fetches = 0;
      const graph = createGraphAdapter({
        tokenProvider: async () => "t",
        retryBackoffMs: 0,
        fetchImpl: (async () => { fetches += 1; throw Object.assign(new Error("aborted"), { name: "AbortError" }); }) as typeof fetch,
      });
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, onWait: (wait) => waits.push(liveCollectionWaitText(wait)) });
      assert.equal(fetches, 4);
      assert.deepEqual(waits, [2, 3, 4].map((attempt) => `Microsoft Graph is slow to respond; retrying (attempt ${attempt} of 4)`));
      assert.equal(collection.record.stopReason, "error");
      assert.equal(collection.stopDetail, "Microsoft Graph did not answer in time. Try again in a few minutes.");
      assert.equal(liveCoverageText(collection, { exact: false }), "No interactive sign-ins were collected. Microsoft Graph did not answer in time. Try again in a few minutes. Earlier entries were not collected.");
    });
  });

  it("Stop ends the collection with the covered part as partial, and no error text", async () => {
    await withStore(async (_store, collect) => {
      const user = new AbortController();
      const stop = new LiveCollectionStop(user.signal);
      const graph = fakeGraph(signIns(5_000, 30), { before: (_request, call) => { if (call === 3) user.abort(); } });
      const collection = await stop.during(() => collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, signal: stop.turnSignal, stop: stop.stopSignal }));
      assert.equal(collection.record.stopReason, "stopped");
      assert.equal(stop.turnSignal.aborted, false, "the turn goes on to show the partial answer");
      assert.equal(graph.requests.length, 3, "no page after Stop");
      const answer = liveCountAnswer({ collection, total: collection.rowCount, span: collection.record.coveredInterval, exact: false });
      assert.match(answer, /^At least [\d,]+ interactive sign-ins from \d+ \w+ to 6 Dec 12:00 UTC\.\n\nInteractive sign-ins collected live from .+\. Collection was stopped; earlier entries were not collected\./);
      assert.doesNotMatch(answer, /abort|error/i);
      // Outside a collection, Stop ends the turn as before.
      const later = new AbortController();
      const idle = new LiveCollectionStop(later.signal);
      later.abort();
      assert.equal(idle.turnSignal.aborted, true);
      assert.equal(idle.stopSignal.aborted, false);
    });
  });

  it("a 403 for a tenant without P1 gives the missing-licence state, in designed copy without Graph's own text", async () => {
    await withStore(async (_store, collect) => {
      const graph = fakeGraph([], { before: () => { throw new GraphAccessDeniedError({ path: "/auditLogs/signIns", method: "GET", errorCode: "Authentication_RequestFromNonPremiumTenantOrB2CTenant", graphMessage: "RAW-GRAPH-TEXT" }); } });
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: null, now: () => NOW });
      assert.equal(collection.record.stopReason, "licence");
      const answer = liveCountAnswer({ collection, total: 0, span: null, exact: false });
      assert.match(answer, /^The sign-ins for this question could not be collected\. This organization's licence does not include sign-in logs through Microsoft Graph; they need Microsoft Entra ID P1 or P2\. Ask your licensing administrator/);
      assert.doesNotMatch(answer, /RAW-GRAPH-TEXT/);
    });
  });

  it("words each error class in designed copy; the raw text goes to the debug log only", async () => {
    const cases: Array<[unknown, RegExp]> = [
      [new Error("Graph rejected the access token (HTTP 401). RAW"), /^Microsoft rejected this organization's sign-in\. Reconnect the organization/],
      [new Error("Graph request timed out after 30000ms: https://graph.microsoft.com/beta/auditLogs/signIns RAW"), /^Microsoft Graph did not answer in time\./],
      [new Error("Graph request failed (https://graph.microsoft.com/beta/auditLogs/signIns): ECONNRESET RAW"), /^Microsoft Graph could not be reached\. Check the network connection/],
      [new Error("Graph responded with HTTP 503 for https://graph.microsoft.com/beta/auditLogs/signIns: RAW"), /^Microsoft Graph had a service error \(HTTP 503\)\./],
      [new Error("Graph responded with HTTP 429 for https://graph.microsoft.com/beta/auditLogs/signIns: RAW"), /^Microsoft kept limiting requests\./],
      [new GraphAccessDeniedError({ path: "/auditLogs/signIns", method: "GET", grantedScopes: [], requiredScopes: ["AuditLog.Read.All"], graphMessage: "RAW" }), /^Microsoft Graph refused access to the sign-in logs \(HTTP 403\)\./],
      [new TypeError("RAW something"), /^Collection stopped on an error OpenAdminOS does not recognise\./],
    ];
    for (const [error, expected] of cases) {
      const { copy } = liveCollectionErrorCopy(error);
      assert.match(copy, expected, String(error));
      assert.doesNotMatch(copy, /RAW/);
      // Not every failure is Graph's: a network fault is not "Microsoft Graph returned an error".
      assert.doesNotMatch(copy, /returned an error/);
    }
    await withStore(async (_store, collect) => {
      // A store that refuses the second page: designed copy, the raw text kept for the debug log, nothing claiming a full collection.
      let writes = 0;
      const collection = await collect({
        graph: fakeGraph(signIns(300, 30)), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW,
        write: () => { if (++writes > 2) throw new Error("SQLITE_FULL RAW"); },
      });
      assert.equal(collection.record.stopReason, "error");
      assert.equal(collection.stopDetail, "The collected sign-ins could not be saved on this device. Check the free disk space, then ask again.");
      assert.match(liveCountAnswer({ collection, total: 0, span: null, exact: false }), /could not be saved on this device/);
    });
  });

  it("a hard abort (the organization closing) leaves no record that reads as a full collection", async () => {
    await withStore(async (store, collect) => {
      const turn = new AbortController();
      const graph = fakeGraph(signIns(5_000, 30), { before: (_request, call) => { if (call === 3) turn.abort(); } });
      await assert.rejects(collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, signal: turn.signal }));
      assert.equal(store.getChatAnswerCollection({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" }), undefined);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 0);
    });
  });

  it("states a P1 or P2 retention only when the asked whole days exceed it", async () => {
    await withStore(async (store, collect) => {
      const graph = fakeGraph(signIns(700, 30));
      const fortyFive = { start: iso(NOW - 45 * DAY), end: iso(NOW) };
      const collection = await collect({ graph, asked: fortyFive, knownRetentionDays: 30, now: () => NOW });
      assert.equal(collection.record.stopReason, "retention");
      assert.equal(graph.requests.length, 1, "one request for 700 entries");
      assert.equal(Date.parse(/ge (\S+) and/.exec(graph.requests[0]!.query!.$filter!)![1]!), NOW - 30 * DAY, "nothing past the 30 days was asked for");
      assert.equal(collection.reachedRetentionLimit, true);
      assert.match(liveCoverageText(collection, { exact: true }), /^Interactive sign-ins collected live from 6 Nov to 6 Dec\. This organization's Microsoft Entra ID P1 or P2 licence keeps sign-in logs for 30 days; covered 30 of the 45 days asked\./);
      // Nothing older exists, so the count is not "at least".
      assert.match(liveCountAnswer({ collection, total: 700, span: collection.record.coveredInterval, exact: true }), /^700 interactive sign-ins from 6 Nov to 6 Dec 12:00 UTC\./);
      // A grouped read whose rows name no user says so, never "0 users"; another field is worded, not its path (review D1).
      assert.match(liveCountAnswer({ collection, total: 700, span: collection.record.coveredInterval, exact: true, distinct: { userPrincipalName: 0 } }), /\n\nNo user is recorded for them\.\n\n/);
      assert.match(liveCountAnswer({ collection, total: 700, span: collection.record.coveredInterval, exact: true, distinct: { clientAppUsed: 3 } }), /\n\nThey have 3 different client app values\.\n\n/);
      store.resetChatAnswerRows({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" });
    });
    await withStore(async (_store, collect) => {
      // A 30-day ask from midnight, run at 10:00 UTC: 30.4 days, not more than 30 whole days. No retention line.
      const tenAm = Date.parse("2026-12-06T10:00:00.000Z");
      const collection = await collect({ graph: fakeGraph(signIns(300, 30, tenAm)), asked: { start: "2026-11-06T00:00:00.000Z", end: iso(tenAm) }, knownRetentionDays: 30, now: () => tenAm });
      assert.equal(collection.record.stopReason, null);
      assert.doesNotMatch(liveCoverageText(collection, { exact: true }), /keeps sign-in logs/);
    });
  });

  it("a Free or unknown tier is not stated as a retention: reads at most 30 days and words what Graph returned", async () => {
    await withStore(async (_store, collect) => {
      // Entries for 7 days only, on a 45-day ask, tier unverified.
      const graph = fakeGraph(signIns(700, 7));
      const collection = await collect({ graph, asked: { start: iso(NOW - 45 * DAY), end: iso(NOW) }, knownRetentionDays: knownSignInRetentionDays("free"), now: () => NOW });
      assert.equal(collection.record.knownRetentionDays, null);
      assert.equal(collection.record.stopReason, "retention");
      assert.equal(graph.requests.length, 1);
      assert.equal(Date.parse(/ge (\S+) and/.exec(graph.requests[0]!.query!.$filter!)![1]!), NOW - 30 * DAY);
      const text = liveCoverageText(collection, { exact: true });
      assert.equal(text, "Interactive sign-ins collected live from 6 Nov to 6 Dec. Microsoft Entra keeps sign-in logs for 30 days at most, so 30 of the 45 days asked were read. Graph returned no entries older than 29 Nov.");
      assert.doesNotMatch(text, /keeps sign-in logs for 7 days/);
    });
  });
});

describe("live sign-in collection, review round 2", () => {
  it("a Free tier with a 403 for missing consent or role is not worded as a missing licence; an expired MSAL sign-in asks to reconnect", () => {
    const refusal = new GraphAccessDeniedError({ path: "/auditLogs/signIns", method: "GET", entraTier: "free", grantedScopes: ["AuditLog.Read.All"], requiredScopes: ["AuditLog.Read.All"] });
    const free = liveCollectionErrorCopy(refusal, "free");
    assert.equal(free.reason, "error");
    assert.match(free.copy, /^Microsoft Graph refused access to the sign-in logs \(HTTP 403\)\./);
    assert.doesNotMatch(free.copy, /licence/);
    // Graph's own premium-licence code still is a licence refusal, whatever the tier.
    assert.equal(liveCollectionErrorCopy(new GraphAccessDeniedError({ path: "/auditLogs/signIns", method: "GET", errorCode: "Authentication_RequestFromNonPremiumTenantOrB2CTenant" }), "free").reason, "licence");
    for (const message of ["Cached refresh token is no longer valid for home-1. Reconnect the tenant.", "No cached account for homeAccountId home-1 in directory tenant-1. Reconnect the tenant."]) {
      assert.equal(liveCollectionErrorCopy(new Error(message)).copy, "Microsoft rejected this organization's sign-in. Reconnect the organization, then ask again.");
    }
  });

  it("an answer with nothing of the read collected says why (Stop, time limit)", () => {
    for (const [stopReason, reason] of [["stopped", /Collection was stopped/], ["time-budget", /5-minute limit/]] as const) {
      const collection = { record: { askedInterval: thirtyDays, coveredInterval: null, knownRetentionDays: 30, stopReason }, rowCount: 0 };
      const answer = liveCountAnswer({ collection, total: 0, span: null, exact: false });
      assert.match(answer, /^The sign-ins for this question were not collected\. No interactive sign-ins were collected\./);
      assert.match(answer, reason);
    }
  });

  it("a failed append stops with the store-error state, covering only the rows committed before it", async () => {
    await withStore(async (store, collect) => {
      const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
      let writes = 0;
      // 1,500 a day: the first page of the newest day is committed, the second page's append fails once.
      const collection = await collect({
        graph: fakeGraph(signIns(15_000, 10)), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW,
        write: (rows, record) => {
          writes += 1;
          if (writes === 3) throw new Error("SQLITE_BUSY RAW");
          store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt: iso(NOW) });
        },
      });
      assert.equal(collection.record.stopReason, "error");
      assert.equal(collection.stopDetail, "The collected sign-ins could not be saved on this device. Check the free disk space, then ask again.");
      assert.equal(collection.rowCount, 1_000);
      const kept = store.getChatAnswerCollection(scope)!;
      assert.equal(kept.rowCount, 1_000);
      assert.equal(kept.stopReason, "error");
      // Covered back to just after the oldest committed entry, not to the uncommitted page.
      assert.equal(kept.coveredInterval?.start, iso(Date.parse(collection.oldestEntry!) + 1));
    });
  });

  it("keeps a sub-second asked end: the Graph bound is rounded up and the rows are kept to the asked end", async () => {
    await withStore(async (_store, collect) => {
      const end = "2026-12-06T10:00:00.900Z";
      const rows = [
        { id: "late", createdDateTime: "2026-12-06T10:00:00.950Z", isInteractive: true, status: { errorCode: 0 } },
        { id: "in", createdDateTime: "2026-12-06T10:00:00.500Z", isInteractive: true, status: { errorCode: 0 } },
        { id: "older", createdDateTime: "2026-12-05T10:00:00Z", isInteractive: true, status: { errorCode: 0 } },
      ];
      const graph = fakeGraph(rows);
      const collection = await collect({ graph, asked: { start: iso(Date.parse(end) - 2 * DAY), end }, knownRetentionDays: 30, now: () => Date.parse(end) });
      assert.match(graph.requests[0]!.query!.$filter!, /le 2026-12-06T10:00:01Z$/);
      assert.equal(collection.rowCount, 2, "the .500 entry is kept, the .950 one is after the asked end");
    });
  });

  it("at the row budget, entries sharing the boundary instant are outside the covered window", async () => {
    await withStore(async (_store, collect) => {
      const tied = "2026-12-06T08:00:00Z";
      const rows = [
        ...Array.from({ length: 3 }, (_, i) => ({ id: `new-${i}`, createdDateTime: "2026-12-06T11:00:00Z" })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `tied-${i}`, createdDateTime: tied })),
      ];
      const collection = await collect({ graph: fakeGraph(rows), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, rowLimit: 5 });
      assert.equal(collection.record.stopReason, "row-budget");
      assert.equal(collection.record.coveredInterval?.start, iso(Date.parse(tied) + 1));
    });
  });
});

describe("live sign-in collection, one query paged through nextLink", () => {
  it("a tiny tenant (209 sign-ins) is collected in one request, exact and complete", async () => {
    await withStore(async (_store, collect) => {
      const graph = fakeGraph(signIns(209, 30));
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW });
      assert.equal(graph.requests.length, 1);
      assert.deepEqual(graph.requests[0]!.query, {
        ...(graph.requests[0]!.query!.$select ? { $select: graph.requests[0]!.query!.$select } : {}),
        $top: "1000",
        $orderby: "createdDateTime desc",
        $filter: "createdDateTime ge 2026-11-06T12:00:00Z and createdDateTime le 2026-12-06T12:00:00Z",
      });
      assert.equal(collection.record.stopReason, null);
      assert.equal(collection.rowCount, 209);
      assert.deepEqual(collection.record.coveredInterval, thirtyDays);
    });
  });

  it("Stop between pages keeps the committed pages and covers back to just after their oldest entry", async () => {
    await withStore(async (store, collect) => {
      const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
      const stop = new AbortController();
      const graph = fakeGraph(signIns(2_500, 30));
      let writes = 0;
      const collection = await collect({
        graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, stop: stop.signal,
        write: (rows, record) => {
          store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt: iso(NOW) });
          // Stop after the second page was appended, before the third is asked for.
          if (++writes === 3) stop.abort();
        },
      });
      assert.equal(graph.requests.length, 2);
      assert.equal(collection.record.stopReason, "stopped");
      assert.equal(collection.rowCount, 2_000);
      const kept = store.getChatAnswerCollection(scope)!;
      assert.equal(kept.rowCount, 2_000);
      assert.equal(kept.coveredInterval?.start, iso(Date.parse(collection.oldestEntry!) + 1));
      assert.equal(kept.coveredInterval?.end, thirtyDays.end);
    });
  });

  it("a failed append on a later page keeps only the committed pages' coverage", async () => {
    await withStore(async (store, collect) => {
      const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
      let writes = 0;
      let committedOldest: string | undefined;
      const collection = await collect({
        graph: fakeGraph(signIns(3_500, 30)), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW,
        write: (rows, record) => {
          // The third page's append fails: two pages are committed.
          if (++writes === 4) throw new Error("SQLITE_FULL RAW");
          store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt: iso(NOW) });
          const last = rows.at(-1) as { createdDateTime?: string } | undefined;
          if (last?.createdDateTime) committedOldest = last.createdDateTime;
        },
      });
      assert.equal(collection.record.stopReason, "error");
      assert.equal(collection.rowCount, 2_000);
      const kept = store.getChatAnswerCollection(scope)!;
      assert.equal(kept.rowCount, 2_000);
      assert.equal(kept.coveredInterval?.start, iso(Date.parse(committedOldest!) + 1));
      assert.match(liveCountAnswer({ collection, total: 2_000, span: kept.coveredInterval, exact: false }), /^At least 2,000 /);
    });
  });

  it("entries sharing the boundary instant at a page cut are outside the covered window when the read stops there", async () => {
    const tied = "2026-12-05T08:00:00Z";
    // 998 newer entries, then 5 at one instant: the first page ends with two of them, the next page holds three.
    const rows = [
      ...Array.from({ length: 998 }, (_, i) => ({ id: `new-${i}`, createdDateTime: iso(NOW - (i + 1) * 60_000).replace(/\.\d{3}Z$/, "Z") })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: `tied-${i}`, createdDateTime: tied })),
    ];
    await withStore(async (_store, collect) => {
      const stop = new AbortController();
      const graph = fakeGraph(rows, { before: (_request, call) => { if (call === 1) stop.abort(); } });
      const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, stop: stop.signal });
      assert.equal(graph.requests.length, 1);
      assert.equal(collection.record.stopReason, "stopped");
      assert.equal(collection.rowCount, 1_000);
      assert.equal(collection.oldestEntry, iso(Date.parse(tied)));
      // The tied instant is not covered: its three entries on the next page were not read.
      assert.equal(collection.record.coveredInterval?.start, iso(Date.parse(tied) + 1));
    });
    await withStore(async (_store, collect) => {
      // Read through the cut, the same entries are all collected and the floor is covered.
      const full = await collect({ graph: fakeGraph(rows), asked: thirtyDays, knownRetentionDays: 30, now: () => NOW });
      assert.equal(full.rowCount, 1_003);
      assert.deepEqual(full.record.coveredInterval, thirtyDays);
    });
  });

  it("an asked period that ended before the 30-day limit sends no request and covers nothing, never exact (review)", async () => {
    for (const knownRetentionDays of [30, null]) {
      await withStore(async (_store, collect) => {
        const graph = fakeGraph(signIns(209, 30));
        const asked = { start: iso(NOW - 40 * DAY), end: iso(NOW - 35 * DAY) };
        const collection = await collect({ graph, asked, knownRetentionDays, now: () => NOW });
        assert.equal(graph.requests.length, 0);
        assert.equal(collection.record.stopReason, "retention");
        assert.equal(collection.record.coveredInterval, null);
        assert.equal(collection.rowCount, 0);
        const answer = liveCountAnswer({ collection, total: 0, span: null, exact: false });
        assert.equal(answer, knownRetentionDays === 30
          ? "The sign-ins for this question were not collected. No interactive sign-ins were collected. This organization's Microsoft Entra ID P1 or P2 licence keeps sign-in logs for 30 days; the asked period ended before that."
          : "The sign-ins for this question were not collected. No interactive sign-ins were collected. Microsoft Entra keeps sign-in logs for 30 days at most; the asked period ended before that.");
      });
    }
  });

  it("a later page with an entry newer than a committed one keeps the earlier coverage and stops, not exact (review)", async () => {
    await withStore(async (store) => {
      const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
      const rows = signIns(1_500, 30);
      // The second page starts with an entry newer than the first page's oldest.
      const newer = rows[1_000]!;
      rows[1_000] = { ...newer, createdDateTime: rows[10]!.createdDateTime };
      const pages = [rows.slice(0, 1_000), rows.slice(1_000)];
      const graph = fakeGraph([]);
      graph.request = async (request) => {
        graph.requests.push(request);
        const index = graph.requests.length - 1;
        return { value: pages[index], ...(index === 0 ? { "@odata.nextLink": "https://graph.microsoft.com/beta/auditLogs/signIns?$skiptoken=1000" } : {}) };
      };
      const result = await collectSignIns({
        graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW,
        write: (written, record) => { store.appendChatAnswerRows({ ...scope, resource: "signIns", rows: written, record, collectedAt: iso(NOW) }); },
      });
      assert.equal(graph.requests.length, 2);
      assert.equal(result.record.stopReason, "error");
      assert.equal(result.rowCount, 1_000);
      assert.equal(result.reachedRetentionLimit, false);
      assert.equal(result.stopDetail, "Microsoft Graph returned the sign-ins out of order, so collection stopped after the last page in order. Ask again to retry.");
      assert.match(result.errorDetail!, /is newer than the committed oldest entry/, "the debug log gets the detail");
      const kept = store.getChatAnswerCollection(scope)!;
      assert.equal(kept.rowCount, 1_000);
      assert.equal(kept.coveredInterval?.start, iso(Date.parse(String(rows[999]!.createdDateTime)) + 1));
    });
  });

  it("a page out of order past the room left is refused before any of it is covered (Astra)", async () => {
    await withStore(async (store) => {
      const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
      const at = (hour: number) => `2026-12-06T${String(hour).padStart(2, "0")}:00:00Z`;
      // Room for two rows; the omitted third entry (11:00) is newer than the second (10:00).
      const page = [12, 10, 11].map((hour) => ({ ...signIns(1, 1)[0]!, id: `order-${hour}`, createdDateTime: at(hour) }));
      const graph = fakeGraph([]);
      graph.request = async (request) => {
        graph.requests.push(request);
        return { value: page };
      };
      const result = await collectSignIns({
        graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW, rowLimit: 2,
        write: (written, record) => { store.appendChatAnswerRows({ ...scope, resource: "signIns", rows: written, record, collectedAt: iso(NOW) }); },
      });
      assert.equal(result.record.stopReason, "error");
      assert.equal(result.rowCount, 0);
      assert.equal(result.stopDetail, "Microsoft Graph returned the sign-ins out of order, so collection stopped after the last page in order. Ask again to retry.");
      assert.match(result.errorDetail!, /is newer than the preceding entry/);
      const kept = store.getChatAnswerCollection(scope);
      assert.ok(!kept?.coveredInterval || Date.parse(kept.coveredInterval.start) > Date.parse(at(11)), "11:00 is not covered");
    });
  });

  it("a nextLink off graph.microsoft.com/beta is refused before it is requested", async () => {
    for (const nextLinkBase of ["https://evil.example/beta", "https://graph.microsoft.com/v1.0"]) {
      await withStore(async (store, collect) => {
        const graph = fakeGraph(signIns(1_500, 30), { nextLinkBase });
        const collection = await collect({ graph, asked: thirtyDays, knownRetentionDays: 30, now: () => NOW });
        assert.equal(graph.requests.length, 1, nextLinkBase);
        assert.equal(collection.record.stopReason, "error");
        assert.equal(collection.rowCount, 1_000);
        assert.equal(store.getChatAnswerCollection({ tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" })?.coveredInterval?.start, iso(Date.parse(collection.oldestEntry!) + 1));
      });
    }
  });
});

describe("live sign-ins in the cache tools", () => {
  async function withTools(run: (ctx: IntuneChatToolContext, asks: Array<{ start: string; end: string }>, tables: ChatDataTable[]) => Promise<void>, options: { questionDays?: number; live?: (now: number) => Array<Record<string, unknown>> } = {}): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-live-tools-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    const now = Date.now();
    try {
      store.createConversation({ id: "chat_1", title: "Sign-ins", tenantId: "tenant-1", now: iso(now) });
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: iso(now), rows: signIns(70, 7, now) });
      const live = options.live?.(now) ?? signIns(300, 30, now);
      const asks: Array<{ start: string; end: string }> = [];
      const tables: ChatDataTable[] = [];
      let current: Promise<LiveSignInCollection> | undefined;
      const ctx = {
        tenantId: "tenant-1",
        store,
        grantedScopes: new Set(["AuditLog.Read.All"]),
        attachTable: (table: ChatDataTable) => { tables.push(table); return true; },
        liveSignIns: {
          ...(options.questionDays ? { questionDays: options.questionDays } : {}),
          // One collection per answer, as the service keeps it.
          collect: (asked: { start: string; end: string; openEnded?: boolean }) => (current ??= (async () => {
            asks.push(asked);
            const scope = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };
            const { errorDetail: _raw, ...result } = await collectSignIns({ graph: fakeGraph(live), asked, knownRetentionDays: 30, write: (rows, record: ChatAnswerCollectionRecord) => { store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt: iso(now) }); } });
            return { ...scope, collectedAt: iso(now), ...result, ...(asked.openEnded ? { openEnded: true } : {}) };
          })()),
        },
      } as unknown as IntuneChatToolContext;
      await run(ctx, asks, tables);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("a read past the cached window starts the collection by itself; the result holds no row value and code writes the answer", async () => {
    await withTools(async (ctx, asks, tables) => {
      const params = { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 30 } }, list: true };
      const execution = await executeIntuneChatTool(ctx, "count_cached", params);
      assert.equal(execution.trace.error, undefined, execution.trace.error);
      assert.equal(asks.length, 1, "no prompt: the read collected");
      const result = execution.result as Record<string, unknown>;
      assert.equal(result.totalCount, 60);
      assert.equal(result.exact, true);
      assert.equal(result.rows, undefined);
      assert.doesNotMatch(JSON.stringify(result), /user\d+@contoso|App \d/);
      const live = liveSignInResult(ctx, "count_cached", params, execution.result)!;
      assert.equal(live.metadata.rowCount, 60);
      const answer = live.answer();
      assert.match(answer, /^60 interactive sign-ins from \d+ \w+ up to \d+ \w+ \d\d:\d\d UTC failed\.\n\nInteractive sign-ins collected live from \d+ \w+ to \d+ \w+\.\n\nThe table lists them\.\n\nThese rows were not sent to the model\./);
      assert.doesNotMatch(answer, /user\d+@contoso/);
      assert.equal(tables.length, 1);
      assert.equal(tables[0]!.totalCount, 60);
      assert.match(tables[0]!.liveCoverage!, /^Interactive sign-ins collected live/);
      // The caption words the filter plainly, with no field path, operator or ISO date (e2e D4).
      assert.match(tables[0]!.filters, /^Interactive sign-ins that failed, \d+ \w+ to \d+ \w+$/);

      // A grouped count puts the breakdown in a table, not in the answer text; it reuses the answer's collection.
      const grouped = { resource: "signIns", where: { createdDateTime: { withinLastDays: 30 } }, groupBy: ["userPrincipalName"] };
      const second = await executeIntuneChatTool(ctx, "count_cached", grouped);
      assert.equal(asks.length, 1);
      const groupedAnswer = liveSignInResult(ctx, "count_cached", grouped, second.result)!.answer();
      assert.match(groupedAnswer, /The breakdown by user principal name is in the table\./);
      assert.doesNotMatch(groupedAnswer, /@contoso/);
      assert.deepEqual(tables[1]!.columns, ["userPrincipalName", "Sign-ins"]);
    });
  });

  it("'which users failed to sign in' is answered by code in users, not in failed sign-ins (e2e D1)", async () => {
    // Two users with 9 failed sign-ins between them in the last 14 days; the other sign-ins succeeded.
    const live = (now: number) => Array.from({ length: 40 }, (_, index) => ({
      id: `d1-${index}`,
      createdDateTime: new Date(now - (index + 1) * 8 * 60 * 60 * 1000).toISOString(),
      userPrincipalName: index < 9 ? (index % 2 ? "d1-a@contoso.example" : "d1-b@contoso.example") : `d1-ok${index % 6}@contoso.example`,
      isInteractive: true,
      status: { errorCode: index < 9 ? 50126 : 0 },
    }));
    await withTools(async (ctx, _asks, tables) => {
      const question = "Which users failed to sign in in the last 14 days?";
      const call = { tool: "count_cached", params: { resource: "signIns", groupBy: ["userPrincipalName"], where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 14 } } } };
      let modelCalls = 0;
      const llm = {
        available: true, defaultModel: "qwen3.5:4b",
        async complete() { modelCalls += 1; return { text: modelCalls === 1 ? JSON.stringify(call) : "9 users failed to sign in.", model: "qwen3.5:4b" }; },
        async *stream() { yield { delta: "", accumulated: "", done: true, model: "qwen3.5:4b" }; },
      };
      const result = await runAgenticChat({
        question, tenant: { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: iso(NOW) },
        providerId: "ollama", providerIsLocal: true, model: "qwen3.5:4b", llm, tools: ctx, plannedResources: ["signIns"], agentSuggestions: [],
        generatedAt: iso(Date.now()), maxTokens: 900,
      });
      assert.equal(result.ok, true);
      assert.equal(modelCalls, 1, "code wrote the answer: no second model call");
      const answer = result.ok ? result.answer : "";
      assert.match(answer, /^9 interactive sign-ins from .+ failed\.\n\nThey come from 2 users\./, answer);
      assert.doesNotMatch(answer, /9 users|@contoso/);
      assert.equal(tables.at(-1)?.rows.length, 2, "one breakdown row per user");
    }, { questionDays: 14, live });
  });

  it("'list all sign-ins in the last 30 days' is answered by code with the table; a model answer is told no table is shown (e2e D2)", async () => {
    await withTools(async (ctx, _asks, tables) => {
      let listReads = 0;
      ctx.noteCacheList = () => { listReads += 1; };
      const run = async (question: string, call: Record<string, unknown>, final: string) => {
        const prompts: string[] = [];
        const llm = {
          available: true, defaultModel: "qwen3.5:4b",
          async complete(options: { prompt: string }) { prompts.push(options.prompt); return { text: prompts.length === 1 ? JSON.stringify(call) : final, model: "qwen3.5:4b" }; },
          async *stream() { yield { delta: "", accumulated: "", done: true, model: "qwen3.5:4b" }; },
        };
        const result = await runAgenticChat({
          question, tenant: { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: iso(NOW) },
          providerId: "ollama", providerIsLocal: true, model: "qwen3.5:4b", llm, tools: ctx, plannedResources: ["signIns"], agentSuggestions: [],
          generatedAt: iso(Date.now()), maxTokens: 900,
        });
        return { answer: result.ok ? result.answer : "", prompts };
      };
      const listed = await run("List all sign-ins in the last 30 days", { tool: "query_cache", params: { resource: "signIns", where: { createdDateTime: { withinLastDays: 30 } } } }, "unused");
      assert.equal(listed.prompts.length, 1, "code wrote the answer");
      assert.match(listed.answer, /^300 interactive sign-ins from .+\n\n.+\n\nThe table lists them\./, listed.answer);
      assert.equal(tables.at(-1)?.totalCount, 300);
      assert.equal(listReads, 1, "a live list read is a list read for the attachment guard");
      // A call that does not cover the question reaches the model, whose note says no table is shown.
      const before = tables.length;
      const uncovered = await run("List all sign-ins from Budapest in the last 30 days", { tool: "query_cache", params: { resource: "signIns", where: { createdDateTime: { withinLastDays: 30 } } } }, "There are 300 sign-ins.");
      assert.equal(tables.length, before, "no table");
      assert.match(uncovered.prompts[1]!, /no table of them is shown to the admin/);
      assert.doesNotMatch(uncovered.prompts[1]!, /shows these rows to the admin in a table/);
    }, { questionDays: 30 });
  });

  it("a read of 'which users failed' not grouped by user tells the model it counts sign-ins, not users, and sends its answer back once (review D1)", async () => {
    await withTools(async (ctx) => {
      const call = { tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 14 } } } };
      const prompts: string[] = [];
      const llm = {
        available: true, defaultModel: "qwen3.5:4b",
        async complete(options: { prompt: string }) { prompts.push(options.prompt); return { text: prompts.length === 1 ? JSON.stringify(call) : "9 users failed to sign in.", model: "qwen3.5:4b" }; },
        async *stream() { yield { delta: "", accumulated: "", done: true, model: "qwen3.5:4b" }; },
      };
      await runAgenticChat({
        question: "Which users failed to sign in in the last 14 days?", tenant: { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: iso(NOW) },
        providerId: "ollama", providerIsLocal: true, model: "qwen3.5:4b", llm, tools: ctx, plannedResources: ["signIns"], agentSuggestions: [],
        generatedAt: iso(Date.now()), maxTokens: 900,
      });
      assert.match(prompts[1]!, /"questionCheck":"The question says \\"Which users failed to sign in\\" and this count is not grouped by userPrincipalName\./);
      assert.ok(prompts.some((prompt) => prompt.includes("The last count does not answer the question.")), "the final answer was sent back once");
    }, { questionDays: 14 });
  });

  it("a grouped read the model answers tells it how many users there are, apart from the row count (e2e D1)", async () => {
    await withTools(async (ctx) => {
      const params = { resource: "signIns", groupBy: ["userPrincipalName"], where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 30 } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", params);
      const metadata = liveSignInResult(ctx, "count_cached", params, execution.result)!.metadata;
      assert.equal(metadata.rowCount, 60);
      // Every fifth of 300 sign-ins failed, by user0, user5, ... user45 of the 50: ten users.
      assert.deepEqual(metadata.distinctValues, { userPrincipalName: 10 });
      assert.match(JSON.stringify(largeResultObservation(metadata)), /"distinctValuesNote":"rowCount counts rows, one per event/);
    });
  });

  it("resolves the read's window at the ask time, not after the collection ran (e2e minor)", async () => {
    await withTools(async (ctx, asks) => {
      const collect = ctx.liveSignIns!.collect;
      const realNow = Date.now;
      // The collection takes a minute: the clock is a minute later when it returns.
      ctx.liveSignIns!.collect = async (asked) => { const done = await collect(asked); const later = realNow() + 60_000; Date.now = () => later; return done; };
      try {
        const execution = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { createdDateTime: { withinLastDays: 14 } } });
        const description = (execution.result as { queryDescription: string }).queryDescription;
        const start = Date.parse(/ from (\S+) up to /.exec(description)![1]!);
        assert.ok(start - Date.parse(asks[0]!.start) < 5_000, `${description} starts at the ask time`);
        assert.equal((execution.result as { exact: boolean }).exact, true);
      } finally { Date.now = realNow; }
    });
  });

  it("counts and words the read's own 10 days when the question asked 30 (review F1)", async () => {
    await withTools(async (ctx) => {
      const params = { resource: "signIns", where: { createdDateTime: { withinLastDays: 10 } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", params);
      const result = execution.result as { totalCount: number; exact: boolean };
      assert.equal(result.totalCount, 100, "300 sign-ins over 30 days: 100 in the last 10");
      assert.equal(result.exact, true);
      const answer = liveSignInResult(ctx, "count_cached", params, execution.result)!.answer();
      const cutoff = (execution.result as { live: { span: { end: string } } }).live.span.end;
      assert.equal(answer.split("\n\n")[0], `100 interactive sign-ins from ${liveDay(iso(Date.now() - 10 * DAY))} up to ${liveTime(cutoff)}.`);
    }, { questionDays: 30 });
  });

  it("a later, wider read is answered from the answer's one collection as 'at least', and replaces no rows (review F2)", async () => {
    await withTools(async (ctx, asks) => {
      await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { createdDateTime: { withinLastDays: 10 } } });
      const rowsBefore = ctx.store.getLocalDataSummary().chatAnswerRowCount;
      const wider = { resource: "signIns", where: { createdDateTime: { withinLastDays: 20 } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", wider);
      assert.equal(asks.length, 1, "no second collection");
      assert.equal(ctx.store.getLocalDataSummary().chatAnswerRowCount, rowsBefore);
      const result = execution.result as { totalCount: number; exact: boolean };
      assert.equal(result.exact, false);
      assert.match(liveSignInResult(ctx, "count_cached", wider, execution.result)!.answer(), /^At least 100 interactive sign-ins from \d+ \w+ up to .+ UTC\.\n\nInteractive sign-ins collected live from .+\. Sign-ins are collected once per answer; earlier entries were not collected for this one\./);
    });
  });

  it("a read with only an upper bound before the cache window collects back to the 30-day limit", async () => {
    await withTools(async (ctx, asks) => {
      const upper = iso(Date.now() - 10 * DAY);
      const params = { resource: "signIns", filters: [{ field: "createdDateTime", op: "lt", value: upper }] };
      const execution = await executeIntuneChatTool(ctx, "count_cached", params);
      assert.equal(asks.length, 1);
      assert.ok(Math.abs(Date.parse(asks[0]!.start) - (Date.now() - 30 * DAY)) < 60_000);
      assert.equal(asks[0]!.end, upper);
      assert.equal((execution.result as { totalCount: number }).totalCount, 200);
    });
  });

  it("a reused collection is exact only when it holds both ends of the read (review round 2)", async () => {
    await withTools(async (ctx, asks) => {
      const day = (days: number) => iso(Date.now() - days * DAY);
      const first = { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: day(26) }, { field: "createdDateTime", op: "lte", value: day(16) }] };
      const one = await executeIntuneChatTool(ctx, "count_cached", first);
      assert.equal((one.result as { exact: boolean }).exact, true);
      const later = { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: day(24) }, { field: "createdDateTime", op: "lte", value: day(11) }] };
      const two = await executeIntuneChatTool(ctx, "count_cached", later);
      assert.equal(asks.length, 1);
      assert.equal((two.result as { exact: boolean }).exact, false, "the read ends after what was collected");
      assert.match(liveSignInResult(ctx, "count_cached", later, two.result)!.answer(), /^At least \d+ interactive sign-ins from .+\n\n.+Sign-ins are collected once per answer; newer entries were not collected for this one\./);
    });
  });

  for (const [name, upper] of [["an open-ended read", undefined], ["an explicit upper bound after the collection time", 60 * 60 * 1000]] as const) {
    it(`${name} after a historical collection misses the newer entries: 'at least', never complete (review round 3)`, async () => {
      await withTools(async (ctx, asks) => {
        const day = (days: number) => iso(Date.now() - days * DAY);
        await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: day(26) }, { field: "createdDateTime", op: "lte", value: day(16) }] });
        const onward = { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: day(24) }, ...(upper ? [{ field: "createdDateTime", op: "lte", value: iso(Date.now() + upper) }] : [])] };
        const execution = await executeIntuneChatTool(ctx, "count_cached", onward);
        assert.equal(asks.length, 1);
        const result = execution.result as { exact: boolean; complete: boolean; totalCount: number };
        assert.equal(result.exact, false);
        assert.equal(result.complete, false);
        assert.equal(result.totalCount, 80, "days 24 to 16 of 300 over 30 days");
        const answer = liveSignInResult(ctx, "count_cached", onward, execution.result)!.answer();
        assert.match(answer, /^At least 80 interactive sign-ins from .+\n\nInteractive sign-ins collected live from .+\. Sign-ins are collected once per answer; newer entries were not collected for this one\./);
        assert.doesNotMatch(answer, /earlier entries/);
      });
    });
  }

  it("an explicit upper bound past the covered end is never exact; at the covered end it is (review round 4)", async () => {
    await withTools(async (ctx) => {
      const day = (days: number) => Date.now() - days * DAY;
      // The collection covers day 26 to a fixed end T; a later read runs to T + 30 s, inside a collection made 45 s later.
      const end = day(16);
      await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: iso(day(26)) }, { field: "createdDateTime", op: "lte", value: iso(end) }] });
      const past = { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: iso(day(24)) }, { field: "createdDateTime", op: "lte", value: iso(end + 30_000) }] };
      const late = (await executeIntuneChatTool(ctx, "count_cached", past)).result as { exact: boolean; live: { missing?: string } };
      assert.equal(late.exact, false);
      assert.equal(late.live.missing, "newer");
      const at = { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: iso(day(24)) }, { field: "createdDateTime", op: "lte", value: iso(end) }] };
      assert.equal(((await executeIntuneChatTool(ctx, "count_cached", at)).result as { exact: boolean }).exact, true);
    });
  });

  it("a fresh open-ended read is exact up to a stated cutoff, the collection's covered end (review round 4)", async () => {
    await withTools(async (ctx) => {
      const params = { resource: "signIns", where: { createdDateTime: { withinLastDays: 20 } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", params);
      const result = execution.result as { exact: boolean; live: { span: { end: string }; record: { coveredInterval: { end: string } } } };
      assert.equal(result.exact, true);
      assert.equal(result.live.span.end, result.live.record.coveredInterval.end, "the cutoff is the covered end");
      const answer = liveSignInResult(ctx, "count_cached", params, execution.result)!.answer();
      assert.equal(answer.split("\n\n")[0], `200 interactive sign-ins from ${liveDay(iso(Date.now() - 20 * DAY))} up to ${liveTime(result.live.span.end)}.`);
    });
  });

  it("a day window with a later explicit upper bound is never exact past the covered end (review round 5)", async () => {
    await withTools(async (ctx) => {
      const end = Date.now() - 16 * DAY;
      await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", filters: [{ field: "createdDateTime", op: "gte", value: iso(Date.now() - 26 * DAY) }, { field: "createdDateTime", op: "lte", value: iso(end) }] });
      const combined = { resource: "signIns", where: { createdDateTime: { withinLastDays: 24, lte: iso(end + 30_000) } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", combined);
      assert.equal(execution.trace.error, undefined, execution.trace.error);
      const result = execution.result as { exact: boolean; live: { missing?: string } };
      assert.equal(result.exact, false);
      assert.equal(result.live.missing, "newer");
      assert.match(liveSignInResult(ctx, "count_cached", combined, execution.result)!.answer(), /^At least \d+ interactive sign-ins from .+\n\n.+newer entries were not collected for this one\./);
    });
  });

  it("a day window with an earlier explicit upper bound is exact and states that bound (review round 5)", async () => {
    await withTools(async (ctx) => {
      const upper = iso(Date.now() - 2 * DAY);
      const combined = { resource: "signIns", where: { createdDateTime: { withinLastDays: 20, lte: upper } } };
      const execution = await executeIntuneChatTool(ctx, "count_cached", combined);
      assert.equal(execution.trace.error, undefined, execution.trace.error);
      const result = execution.result as { exact: boolean; totalCount: number; live: { span: { end: string } } };
      assert.equal(result.exact, true);
      assert.equal(result.totalCount, 180, "days 20 to 2 of 300 over 30 days");
      assert.equal(result.live.span.end, upper);
      const answer = liveSignInResult(ctx, "count_cached", combined, execution.result)!.answer();
      assert.equal(answer.split("\n\n")[0], `180 interactive sign-ins from ${liveDay(iso(Date.now() - 20 * DAY))} to ${liveTime(upper)}.`);
    });
  });

  it("a read the cache covers collects nothing", async () => {
    await withTools(async (ctx, asks) => {
      const execution = await executeIntuneChatTool(ctx, "count_cached", { resource: "signIns", where: { createdDateTime: { withinLastDays: 5 } } });
      assert.equal(asks.length, 0);
      assert.equal((execution.result as { live?: unknown }).live, undefined);
      assert.equal((execution.result as { exact?: unknown }).exact, true);
    });
  });
});

describe("live sign-ins in Chat (sentinel, Stop, one collection per answer)", () => {
  const tenant: TenantRecord = { id: "tenant-1", displayName: "Contoso", username: "admin@contoso.example", homeAccountId: "home-1", addedAt: "2026-06-01T10:00:00.000Z", entraTier: "p1" };
  const SENTINEL = /SENTINEL-A5/i;
  interface Provider { id: ProviderId; model: string; local: boolean }
  const LOCAL: Provider = { id: "ollama", model: "qwen3.5:4b", local: true };
  const HOSTED: Provider = { id: "anthropic", model: "claude-sonnet-5-5", local: false };
  const isLive = (request: GraphRequestInput) => /createdDateTime le /.test(request.query?.$filter ?? "");

  async function withChatApp(provider: Provider, mode: "auto" | "always-agentic", run: (app: {
    store: AppStateStore; cache: IntelligenceSqliteStore; graph: ReturnType<typeof fakeGraph>; prompts: string[]; script(replies: unknown[]): void;
    consent: Record<string, unknown>; onLiveRead(hook: (call: number) => void): void;
  }) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-live-sentinel-"));
    const statePath = join(dir, "state.json");
    await writeFile(statePath, JSON.stringify({
      activeProviderId: provider.id, providerChosenByUser: true, activeModelByProviderId: { [provider.id]: provider.model },
      installedAgents: [], runs: [], tenants: [tenant], activeTenantId: tenant.id,
    }));
    const originalOllamaUrl = process.env.OPENAGENTS_OLLAMA_URL;
    process.env.OPENAGENTS_OLLAMA_URL = "http://127.0.0.1:9";
    // 60 sign-ins over 20 days; the failed ones by sentinel accounts and apps, some of them older than the cache's 7 days.
    const rows = signIns(60, 20, Date.now(), (index) => index % 5 === 0);
    let liveHook: ((call: number) => void) | undefined;
    let liveReads = 0;
    // Pages of 5, so a Stop can come between the pages of one collection.
    const graph = fakeGraph(rows, { pageSize: 5, before: (request) => { if (isLive(request)) liveHook?.(++liveReads); } });
    const prompts: string[] = [];
    let replies: string[] = [];
    let reply = 0;
    const store = new AppStateStore({
      filePath: statePath, userDataPath: dir, statsApiUrl: "",
      tokenStore: { read: async () => "", write: async () => undefined },
      mcpCatalog: [],
      ...(provider.local ? {} : { providerListFactory: () => providerCatalog.map((entry) => (entry.id === provider.id ? { ...entry, status: "available" as const, models: [provider.model] } : entry)) }),
      graphFactory: () => graph,
      llmFactory: () => ({
        available: true, defaultModel: provider.model,
        ...(provider.local ? { contextWindow: async () => 65_536 } : {}),
        async complete(options) {
          prompts.push(`${options.system ?? ""}\n${options.prompt}`);
          return { text: replies[Math.min(reply++, replies.length - 1)]!, model: provider.model };
        },
        async *stream(options) {
          prompts.push(`${options.system ?? ""}\n${options.prompt}`);
          const text = replies[Math.min(reply++, replies.length - 1)]!;
          yield { delta: text, accumulated: text, done: false, model: provider.model };
          yield { delta: "", accumulated: text, done: true, model: provider.model };
        },
      }),
    });
    try {
      await store.setChatInvestigationMode(mode);
      const cache = (store as unknown as { requireIntelligenceStore(): IntelligenceSqliteStore }).requireIntelligenceStore();
      cache.replaceGraphResources({
        tenantId: tenant.id, resource: "signIns", label: "signIns", scopeSet: [...GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === "signIns")!.scopes],
        refreshedAt: new Date().toISOString(), rows: rows.filter((row) => Date.parse(String(row.createdDateTime)) > Date.now() - 7 * DAY),
      });
      const consent = provider.local ? {} : { hostedProviderConsent: { tenantId: tenant.id, providerId: provider.id, model: provider.model, acknowledgedAt: new Date().toISOString() } };
      await run({
        store, cache, graph, prompts, consent,
        script(next) { replies = next.map((item) => (typeof item === "string" ? item : JSON.stringify(item))); reply = 0; },
        onLiveRead(hook) { liveHook = hook; },
      });
    } finally {
      store.close();
      if (originalOllamaUrl === undefined) delete process.env.OPENAGENTS_OLLAMA_URL;
      else process.env.OPENAGENTS_OLLAMA_URL = originalOllamaUrl;
      await rm(dir, { recursive: true, force: true });
    }
  }

  const failedThirtyDays = { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 30 } }, list: true };

  for (const c of [
    { name: "local provider, tool loop", provider: LOCAL, pack: false },
    { name: "mocked hosted provider, tool loop", provider: HOSTED, pack: false },
    // A 1-6B local model in auto mode skips the loop: the answer pack reads the question's filter and collects too.
    { name: "local 4B, answer pack", provider: LOCAL, pack: true },
  ]) {
    it(`no row value reaches a model request in either turn: ${c.name}`, async () => {
      await withChatApp(c.provider, c.pack ? "auto" : "always-agentic", async ({ store, graph, prompts, script, consent }) => {
        script(c.pack ? ["Model answer."] : [{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
        const first = await store.sendIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?", ...consent });
        const answer = first.assistantMessage;
        assert.equal(answer.status, "completed", answer.content);
        assert.match(answer.content, /^12 interactive sign-ins from \d+ \w+ up to \d+ \w+ \d\d:\d\d UTC failed\.\n\nInteractive sign-ins collected live from [^\n]+\.[\s\S]*Open the collected results below or export them as CSV\.$/);
        assert.ok(graph.requests.some(isLive), "the answer collected live");
        assert.doesNotMatch(answer.content, SENTINEL);
        assert.match(JSON.stringify(answer.dataTables), SENTINEL);
        assert.equal(answer.dataTables?.[0]?.partial, false);
        assert.ok(answer.steps?.some((step) => step.title === "Collecting sign-ins" && step.status === "completed"));
        const firstTurn = prompts.length;

        script(c.pack ? ["That answer counted 12 sign-ins."] : [
          ...(c.provider.local ? [{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 } } } }] : []),
          { kind: "tenant", sources: [], final: true, answer: "That answer counted 12 sign-ins." },
        ]);
        const second = await store.streamIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id, ...consent }, () => {});
        assert.equal(second.assistantMessage.status, "completed", second.assistantMessage.content);
        assert.ok(prompts.length > firstTurn, "the follow-up made a model request");
        assert.ok(prompts.slice(firstTurn).some((prompt) => prompt.includes("12 interactive sign-ins")), "the follow-up carried the first answer");
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      });
    });
  }

  it("Stop during the collection ends the turn with the partial answer, also with a failed lookup pending: no further model call", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, prompts, script, onLiveRead }) => {
      const stop = new AbortController();
      onLiveRead((call) => { if (call === 3) stop.abort(); });
      script([
        // A failed read keeps the lookup pending, which otherwise keeps code from answering.
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "groups", where: { nosuchfield: "x" } } },
        { tool: "count_cached", params: failedThirtyDays },
        { final: true, answer: "Model answer." },
      ]);
      const first = await store.streamIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?" }, () => {}, { signal: stop.signal });
      const answer = first.assistantMessage;
      assert.equal(answer.status, "completed", answer.content);
      assert.match(answer.content, /^(?:At least \d+ interactive sign-ins|None of the interactive sign-ins collected) from \d+ \w+ (?:up )?to [^\n]+ failed\.\n\nInteractive sign-ins collected live from .+\. Collection was stopped; earlier entries were not collected\./);
      assert.doesNotMatch(answer.content, /stopped by user|abort|Model answer/i);
      assert.equal(prompts.length, 2, "no model call after Stop");
    });
  });

  it("a refused collection is not tenant data checked: the model's answer after it is not accepted (review round 2)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, script, onLiveRead }) => {
      onLiveRead(() => { throw new GraphAccessDeniedError({ path: "/auditLogs/signIns", method: "GET", errorCode: "Authentication_RequestFromNonPremiumTenantOrB2CTenant" }); });
      script([
        // Not covered (the question asks for no period): the model reads the refusal as metadata and answers.
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 10 } } } },
        { final: true, answer: "Model answer." },
      ]);
      const first = await store.sendIntuneChatMessage({ content: "How many sign-ins failed?" });
      assert.notEqual(first.assistantMessage.content, "Model answer.");
      assert.doesNotMatch(first.assistantMessage.content, /^Model answer/);
    });
  });

  it("one collection per answer: a later, wider read in the same answer neither collects again nor replaces rows", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, cache, graph, prompts, script }) => {
      script([
        // Neither read covers the question (it asks for no period), so the model reads on with metadata only.
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 10 } } } },
        { tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 }, createdDateTime: { withinLastDays: 20 } } } },
        { final: true, answer: "Model answer." },
      ]);
      const first = await store.sendIntuneChatMessage({ content: "How many sign-ins failed?" });
      assert.equal(first.assistantMessage.status, "completed", first.assistantMessage.content);
      assert.equal(graph.requests.filter((request) => isLive(request) && !request.query?.$skiptoken).length, 1, "one query, collected once");
      assert.equal(cache.countChatAnswerRows({ tenantId: tenant.id, conversationId: first.conversation.id, messageId: first.assistantMessage.id })?.total, 30);
      assert.ok(prompts.some((prompt) => prompt.includes("Sign-ins are collected once per answer")), "the wider read's metadata says so");
      assert.equal(first.assistantMessage.dataTables, undefined, "no table for reads that do not answer the question");
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    });
  });

  it("pins a live list's shown rows, in display order, so 'which of these' reads them from the answer's rows (A7 live part)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, cache, graph, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?" });
      const table = first.assistantMessage.dataTables?.[0];
      assert.ok(table?.liveCoverage, "a live table was shown");
      const context = readChatResultContext(cache, first.conversation.id, tenant.id);
      assert.equal(context?.live?.messageId, first.assistantMessage.id);
      assert.equal(context?.resource, "signIns");
      // The pinned ids are the table's rows, in the order shown.
      assert.deepEqual(context?.ids, table!.rows.map((row) => row[table!.columns.indexOf("id")]));
      assert.equal(context?.ids?.length, 12);
      const cachedFailures = cache.countGraphCache({ tenantId: tenant.id, resource: "signIns", filters: [{ field: "status.errorCode", op: "neq", value: 0 }] }).total;
      assert.ok(cachedFailures < 12, "some of the shown rows are older than the cache window");

      const liveReads = graph.requests.filter(isLive).length;
      const before = prompts.length;
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns" } }, { final: true, answer: "Twelve." }]);
      const second = (await store.sendIntuneChatMessage({ content: "How many of these are there?", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.equal(graph.requests.filter(isLive).length, liveReads, "the follow-up collected nothing");
      const observed = prompts.slice(before).find((prompt) => prompt.includes("Observation:"));
      assert.ok(observed, "the model read the follow-up's tool result");
      assert.match(observed!, /"totalCount":\s*12\b/);
      assert.match(observed!, /The earlier list of 12 sign-ins, collected live for that answer\./);
      assert.doesNotMatch(second.content, /re-read the current data/);
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    });
  });

  const { list: _list, ...failedThirtyDaysCount } = failedThirtyDays;

  it("pins the rows a count-only live answer counted, so 'which of these' reads them, not the 7-day cache (e2e round 2, D7)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, cache, graph, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDaysCount }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "How many sign-ins failed in the last 30 days?" });
      assert.equal(first.assistantMessage.dataTables, undefined, "a count shows no table");
      const context = readChatResultContext(cache, first.conversation.id, tenant.id);
      assert.equal(context?.live?.messageId, first.assistantMessage.id);
      assert.equal(context?.ids?.length, 12);
      const liveReads = graph.requests.filter(isLive).length;
      const before = prompts.length;
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns" } }, { final: true, answer: "Twelve." }]);
      const second = (await store.sendIntuneChatMessage({ content: "How many of these are there?", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.equal(graph.requests.filter(isLive).length, liveReads, "the follow-up collected nothing");
      const observed = prompts.slice(before).find((prompt) => prompt.includes("Observation:"));
      assert.match(observed!, /"totalCount":\s*12\b/);
      assert.match(observed!, /The earlier count of 12 sign-ins, collected live for that answer\. Interactive sign-ins collected live from/);
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    });
  });

  it("pins a live count of none with its window, so 'which of these' says none, not the cache's rows (Astra D7)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, cache, graph, prompts, script }) => {
      const none = { resource: "signIns", where: { "status.errorCode": { eq: 99999 }, createdDateTime: { withinLastDays: 30 } } };
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: none }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "How many sign-ins had error code 99999 in the last 30 days?" });
      assert.equal(first.assistantMessage.status, "completed", first.assistantMessage.content);
      const context = readChatResultContext(cache, first.conversation.id, tenant.id);
      assert.equal(context?.live?.messageId, first.assistantMessage.id);
      assert.deepEqual(context?.ids, []);
      const liveReads = graph.requests.filter(isLive).length;
      const before = prompts.length;
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns" } }, { final: true, answer: "None." }]);
      const second = (await store.sendIntuneChatMessage({ content: "Which of these were in Teams?", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.equal(graph.requests.filter(isLive).length, liveReads, "the follow-up collected nothing");
      const observed = prompts.slice(before).find((prompt) => prompt.includes("Observation:"));
      assert.match(observed!, /"totalCount":\s*0\b/);
      assert.match(observed!, /The earlier count of 0 sign-ins, collected live for that answer\. Interactive sign-ins collected live from/);
    });
  });

  it("'Summarize that answer' after a live answer tells the model the collected window, not the 7-day cache (e2e round 2, S3)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDaysCount }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "How many sign-ins failed in the last 30 days?" });
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 } } } }, { final: true, answer: "Twelve failed." }]);
      const before = prompts.length;
      await store.sendIntuneChatMessage({ content: "Summarize that answer", conversationId: first.conversation.id });
      const turn = prompts.slice(before);
      assert.ok(turn.length >= 2);
      for (const prompt of turn) assert.match(prompt, /The earlier answer did not read the cache: its sign-ins were collected live from Microsoft Graph\. The earlier count of 12 sign-ins, collected live for that answer\. Interactive sign-ins collected live from \d{1,2} \w{3} to \d{1,2} \w{3}\..*When you describe that answer, state the window it covered\./s);
    });
  });

  it("a zero on a live answer's pinned rows describes the collected window, not the 7-day cache (e2e D5)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?" });
      script([
        { kind: "tenant", sources: [], tool: "query_cache", params: { resource: "signIns", where: { "status.errorCode": 50053 }, limit: 50 } },
        { final: true, answer: "None of them." },
      ]);
      const before = prompts.length;
      await store.sendIntuneChatMessage({ content: "Which of these returned error code 50053?", conversationId: first.conversation.id });
      const observed = prompts.slice(before).find((prompt) => prompt.includes("Observation:"));
      assert.ok(observed, "the model read the follow-up's tool result");
      assert.match(observed!, /No row matched this filter among the 12 signIns rows of the earlier list, collected live for that answer\. Report no matches in that list, not an empty tenant\. The earlier list of 12 sign-ins, collected live for that answer\. Interactive sign-ins collected live from/);
      assert.doesNotMatch(observed!, /covers only the last 7 days|snapshot holds/);
    });
  });

  for (const c of [
    { name: "local provider", provider: LOCAL, stop: false },
    { name: "mocked hosted provider", provider: HOSTED, stop: false },
    { name: "local provider, stopped collection", provider: LOCAL, stop: true },
    { name: "mocked hosted provider, stopped collection", provider: HOSTED, stop: true },
  ]) {
    it(`a covered list of a live answer's pinned rows is answered by code, with no row value to the model: ${c.name} (A7L-1)`, async () => {
      await withChatApp(c.provider, "always-agentic", async ({ store, cache, prompts, script, consent, onLiveRead }) => {
        const stop = new AbortController();
        if (c.stop) onLiveRead((call) => { if (call === 3) stop.abort(); });
        script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
        const first = await store.streamIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?", ...consent }, () => {}, ...(c.stop ? [{ signal: stop.signal }] : []));
        assert.equal(first.assistantMessage.status, "completed", first.assistantMessage.content);
        const context = readChatResultContext(cache, first.conversation.id, tenant.id);
        assert.ok(context?.live, "the live list was pinned");
        assert.equal(context!.live!.exact, !c.stop);

        script([
          { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", where: { "status.errorCode": { neq: 0 } }, list: true } },
          { final: true, answer: "Model answer." },
        ]);
        const second = (await store.sendIntuneChatMessage({ content: "Which of these sign-ins failed?", conversationId: first.conversation.id, ...consent })).assistantMessage;
        assert.equal(second.status, "completed", second.content);
        assert.match(second.content, new RegExp(`^${context!.ids!.length} collected Sign-in logs of the earlier list failed\\.`));
        assert.doesNotMatch(second.content, /Model answer|cached/);
        const table = second.dataTables?.[0];
        assert.ok(table?.liveCoverage, "the table reads collected");
        assert.match(JSON.stringify(second.dataTables), SENTINEL);
        for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
      });
    });
  }

  it("a breakdown of a live answer's pinned rows gives the model no group key that is a row value (A7L-1)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, prompts, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?" });
      script([
        { kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns", groupBy: "userPrincipalName" } },
        { final: true, answer: "Model answer." },
      ]);
      const before = prompts.length;
      await store.sendIntuneChatMessage({ content: "Which users are behind these?", conversationId: first.conversation.id });
      assert.ok(prompts.slice(before).some((prompt) => /"withheldGroups":\{"userPrincipalName":\d+\}/.test(prompt)), "the breakdown reached the model without its keys");
      for (const prompt of prompts) assert.doesNotMatch(prompt, SENTINEL);
    });
  });

  it("re-reads and says so when the live rows behind 'these' expired (A7 live part)", async () => {
    await withChatApp(LOCAL, "always-agentic", async ({ store, cache, script }) => {
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: failedThirtyDays }, { final: true, answer: "Model answer." }]);
      const first = await store.sendIntuneChatMessage({ content: "Which sign-ins failed in the last 30 days?" });
      assert.ok(readChatResultContext(cache, first.conversation.id, tenant.id)?.live);
      cache.resetChatAnswerRows({ tenantId: tenant.id, conversationId: first.conversation.id, messageId: first.assistantMessage.id });
      script([{ kind: "tenant", sources: [], tool: "count_cached", params: { resource: "signIns" } }, { final: true, answer: "Model answer." }]);
      const second = (await store.sendIntuneChatMessage({ content: "How many of these are there?", conversationId: first.conversation.id })).assistantMessage;
      assert.equal(second.status, "completed", second.content);
      assert.match(second.content, /^The sign-ins collected for the earlier list have expired, so this re-read the current data\.\n\n/);
    });
  });
});
