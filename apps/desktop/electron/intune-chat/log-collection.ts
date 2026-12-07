import { errorIsGraphSignInRejection, graphAccessDenialFromError, type DetectedEntraTier, type GraphRequestPacing, type GraphRetryEvent, type RunGraphApi } from "@openadminos/agent-sdk";

import { graphCacheRequestFromNextLink, unwrapGraphCollectionPage, type GraphCacheRequestPage } from "../state-helpers.js";
import { pathForResource } from "./planner.js";
import { CHAT_ANSWER_ROW_LIMIT, type ChatAnswerCollectionRecord } from "./sqlite-store.js";

/**
 * Live sign-in collection for one Chat answer whose window passes the
 * cached 7 days (SPEC "Large results, live sign-ins and follow-ups",
 * decided 2026-12-06). Paged `/beta/auditLogs/signIns` reads with the
 * existing AuditLog.Read.All scope: one createdDateTime ge/le query over
 * the whole interval, newest first, followed through @odata.nextLink, so the
 * covered window is contiguous from the newest entry (owner decision
 * 2026-12-06: one-day slices cost at least 30 paced requests, about a minute
 * even for a tiny tenant).
 * Every row goes to the answer's temporary store (chat_answer_rows); the
 * cache tables are never written.
 *
 * Graph behaviour relied on (Microsoft Learn, "List signIns", beta, read
 * 2026-12-06): without a signInEventTypes filter only interactive sign-ins
 * are returned; the page size is at most 1,000; the list is newest first
 * and accepts $orderby=createdDateTime desc; a createdDateTime ge/le range
 * is the documented filter; @odata.nextLink continues a page. The 30-day
 * range with $orderby desc and $top 1000 was accepted on a real tenant
 * (2026-12-06) and returned interactive sign-ins only. Retention
 * ("Microsoft Entra data retention"): sign-ins are kept 7 days on Entra ID
 * Free and 30 days on P1 and P2.
 */

/** Per answer: at most 5 minutes of collection, pacer waits included. */
export const LIVE_COLLECTION_TIME_LIMIT_MS = 5 * 60 * 1000;
/** A request still unanswered after this long is reported as slow, before the adapter's own timeout. */
export const SLOW_GRAPH_REQUEST_MS = 15_000;
/** The longest sign-in retention Microsoft Entra offers (P1 and P2); no collection reads further back. */
export const LONGEST_SIGN_IN_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Why a collection ended before covering the asked interval; null in the record means it covered it. */
export type LiveStopReason = "row-budget" | "time-budget" | "stopped" | "retention" | "licence" | "error";

/**
 * Sign-in log retention the detected tier verifies (P1 and P2: 30 days), or
 * null. A Free or unknown tier is not stated as a retention (owner decision,
 * 2026-12-06): the collection reads at most 30 days and words only what
 * Graph returned.
 */
export function knownSignInRetentionDays(tier: DetectedEntraTier | undefined): number | null {
  return tier === "p1" || tier === "p2" ? 30 : null;
}

/** One answer's collection, as the tools read it back. */
export interface LiveSignInCollection {
  conversationId: string;
  messageId: string;
  /** When the collection ran: the table's time. */
  collectedAt: string;
  record: ChatAnswerCollectionRecord;
  rowCount: number;
  /** The oldest createdDateTime collected. */
  oldestEntry?: string;
  /** Code-written text for a licence refusal or an error stop; never Graph's or the system's own text. */
  stopDetail?: string;
  /** The collection read back to the 30-day limit: nothing older can be in Microsoft Entra. */
  reachedRetentionLimit: boolean;
  /** The collection ran up to its own ask time (no upper bound): its covered end is the cutoff "now" was read up to. */
  openEnded?: boolean;
}

/** What a collection run reports while it reads. */
export interface LiveCollectionProgress {
  rows: number;
  oldestEntry?: string;
}

/** Why a page has not arrived yet: Graph is slow to answer, or the adapter is retrying a failed attempt. */
export type LiveCollectionWait = { reason: "slow" } | GraphRetryEvent;

export interface CollectSignInsInput {
  graph: RunGraphApi;
  /** The tenant's reporting-API pacer, shared with cache refresh. */
  pacing?: GraphRequestPacing;
  asked: { start: string; end: string };
  knownRetentionDays: number | null;
  entraTier?: DetectedEntraTier;
  /** A hard stop (the turn or the organization closing): the collection discards its rows and rejects. */
  signal?: AbortSignal;
  /** The admin's Stop: the collection ends and keeps what it covered. */
  stop?: AbortSignal;
  now?: () => number;
  rowLimit?: number;
  timeLimitMs?: number;
  /** Appends rows (possibly none) and saves the record; called before the first request and after every page. */
  write(rows: unknown[], record: ChatAnswerCollectionRecord): void;
  /** Removes what was written, so no record that claims a full collection is left behind. */
  discard?(): void;
  onProgress?(progress: LiveCollectionProgress): void;
  /** A page is late: slow, timed out or failed and being retried. The next progress report replaces it. */
  onWait?(wait: LiveCollectionWait): void;
  slowRequestMs?: number;
}

export interface CollectSignInsResult {
  record: ChatAnswerCollectionRecord;
  rowCount: number;
  oldestEntry?: string;
  stopDetail?: string;
  reachedRetentionLimit: boolean;
  /** The raw error, for the debug log only. */
  errorDetail?: string;
}

/** Graph's form of an instant in a $filter: whole seconds, UTC. */
function filterTime(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

class AnswerStoreError extends Error {}
/** A later page held an entry newer than one already committed: the newest-first order the coverage relies on broke. */
class PageOrderError extends Error {}

/**
 * The designed copy for a collection that ended on an error, by class:
 * licence, other 403, rejected sign-in, timeout, network, Graph service
 * error, throttling that did not end, the local store, anything else.
 */
export function liveCollectionErrorCopy(error: unknown, entraTier?: DetectedEntraTier): { reason: "licence" | "error"; copy: string } {
  // Only a verified P1 or P2 tier is passed on. A Free or unknown tier is never read as the cause of a 403 (owner
  // decision, 2026-12-06): licence versus another refusal is then decided from Graph's own error code alone.
  const tier: DetectedEntraTier = entraTier === "p1" || entraTier === "p2" ? entraTier : "unknown";
  const denial = graphAccessDenialFromError(error, { path: "/auditLogs/signIns", entraTier: tier });
  if (denial?.cause === "missing-licence") {
    return { reason: "licence", copy: `This organization's licence does not include sign-in logs through Microsoft Graph; they need Microsoft Entra ID P1 or P2. ${denial.recovery}` };
  }
  if (denial) return { reason: "error", copy: `Microsoft Graph refused access to the sign-in logs (HTTP 403). ${denial.recovery}` };
  if (error instanceof PageOrderError) return { reason: "error", copy: "Microsoft Graph returned the sign-ins out of order, so collection stopped after the last page in order. Ask again to retry." };
  if (error instanceof AnswerStoreError) return { reason: "error", copy: "The collected sign-ins could not be saved on this device. Check the free disk space, then ask again." };
  // A rejected token, and MSAL finding no valid account or refresh token ("... Reconnect the tenant.").
  if (errorIsGraphSignInRejection(error) || /\bReconnect the tenant\.\s*$/.test(error instanceof Error ? error.message : String(error))) return { reason: "error", copy: "Microsoft rejected this organization's sign-in. Reconnect the organization, then ask again." };
  const message = error instanceof Error ? error.message : String(error);
  if (/^Graph request timed out after /.test(message)) return { reason: "error", copy: "Microsoft Graph did not answer in time. Try again in a few minutes." };
  if (/^Graph request failed \(/.test(message)) return { reason: "error", copy: "Microsoft Graph could not be reached. Check the network connection, then ask again." };
  const status = /^Graph responded with HTTP (\d{3})\b/.exec(message)?.[1];
  if (status === "429") return { reason: "error", copy: "Microsoft kept limiting requests. Try again in a few minutes." };
  if (status?.startsWith("5")) return { reason: "error", copy: `Microsoft Graph had a service error (HTTP ${status}). Try again in a few minutes.` };
  return { reason: "error", copy: "Collection stopped on an error OpenAdminOS does not recognise. The Chat debug log has the details; ask again to retry." };
}

export async function collectSignIns(input: CollectSignInsInput): Promise<CollectSignInsResult> {
  const now = input.now ?? Date.now;
  const rowLimit = input.rowLimit ?? CHAT_ANSWER_ROW_LIMIT;
  const timeLimit = input.timeLimitMs ?? LIVE_COLLECTION_TIME_LIMIT_MS;
  const started = now();
  const endMs = Date.parse(input.asked.end);
  const askedStartMs = Date.parse(input.asked.start);
  // No tier keeps sign-ins longer than 30 days, so no collection reads further back, whatever the tier.
  const limitMs = started - (input.knownRetentionDays ?? LONGEST_SIGN_IN_RETENTION_DAYS) * DAY_MS;
  const floorMs = Math.max(askedStartMs, limitMs);
  const request = pathForResource("signIns");
  const record: ChatAnswerCollectionRecord = {
    askedInterval: { ...input.asked },
    coveredInterval: null,
    knownRetentionDays: input.knownRetentionDays,
    stopReason: null,
    interactiveOnly: true,
  };
  const seen = new Set<string>();
  let rowCount = 0;
  let oldestMs: number | undefined;
  let reachedRetentionLimit = false;
  const write = (rows: unknown[]) => {
    try {
      input.write(rows, record);
    } catch (error) {
      throw new AnswerStoreError(error instanceof Error ? error.message : String(error));
    }
  };
  // The deadline also ends a long pacer wait; the clock check before each request is what a fake clock drives.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeLimit);
  (timer as { unref?: () => void }).unref?.();
  const requestSignal = AbortSignal.any([deadline.signal, ...(input.signal ? [input.signal] : []), ...(input.stop ? [input.stop] : [])]);
  const setCovered = (startMs: number) => {
    record.coveredInterval = { start: new Date(startMs).toISOString(), end: input.asked.end };
  };
  const finish = (reason: LiveStopReason | null, stopDetail?: string, errorDetail?: string): CollectSignInsResult => {
    record.stopReason = reason;
    try {
      write([]);
    } catch (error) {
      // The final record could not be saved: nothing may be left that reads as a fuller collection than it was.
      try { input.discard?.(); } catch { /* the store refuses writes; reads of the answer then find nothing */ }
      record.stopReason = "error";
      record.coveredInterval = null;
      return { record, rowCount: 0, reachedRetentionLimit: false, stopDetail: liveCollectionErrorCopy(error).copy, errorDetail: error instanceof Error ? error.message : String(error) };
    }
    return {
      record, rowCount, reachedRetentionLimit,
      ...(oldestMs !== undefined ? { oldestEntry: new Date(oldestMs).toISOString() } : {}),
      ...(stopDetail ? { stopDetail } : {}),
      ...(errorDetail ? { errorDetail } : {}),
    };
  };
  try {
    write([]);
    if (floorMs >= endMs) {
      // The asked period ended before anything Microsoft Entra keeps: no request, nothing covered, never exact.
      reachedRetentionLimit = true;
      return finish("retention");
    }
    // One newest-first query over the whole interval, paged through @odata.nextLink: a small tenant is one request.
    let next: GraphCacheRequestPage | undefined = {
      path: request.path,
      query: {
        ...(request.select ? { $select: request.select.join(",") } : {}),
        $top: "1000",
        $orderby: "createdDateTime desc",
        // Whole seconds, widened outwards so no asked instant is cut; the rows are kept to the asked interval below.
        $filter: `createdDateTime ge ${filterTime(floorMs)} and createdDateTime le ${filterTime(Math.ceil(endMs / 1000) * 1000)}`,
      },
    };
    while (next) {
      input.signal?.throwIfAborted();
      if (input.stop?.aborted) return finish("stopped");
      if (now() - started >= timeLimit || deadline.signal.aborted) return finish("time-budget");
      // A page that takes long says so, once, unless a retry has already said more. The clock starts when the pacer
      // admits the attempt, so a throttling wait the pacer reports is not called slow.
      let retried = false;
      let slow: ReturnType<typeof setTimeout> | undefined;
      const armSlow = () => {
        clearTimeout(slow);
        if (!input.onWait || retried) return;
        slow = setTimeout(() => { if (!retried) input.onWait?.({ reason: "slow" }); }, input.slowRequestMs ?? SLOW_GRAPH_REQUEST_MS);
        (slow as { unref?: () => void }).unref?.();
      };
      const pacing = input.pacing;
      if (!pacing) armSlow();
      let response: unknown;
      try {
        response = await input.graph.request({
          method: "GET",
          path: next.path,
          ...(next.query ? { query: next.query } : {}),
          signal: requestSignal,
          ...(pacing ? { pacing: { beforeAttempt: async (signal) => { clearTimeout(slow); await pacing.beforeAttempt(signal); armSlow(); }, onThrottled: (ms) => pacing.onThrottled(ms) } } : {}),
          ...(input.onWait ? { onRetry: (event: GraphRetryEvent) => { retried = true; clearTimeout(slow); input.onWait?.(event); } } : {}),
        });
      } finally {
        clearTimeout(slow);
      }
      const page = unwrapGraphCollectionPage(response);
      // A page can repeat a row: each id counts once.
      const fresh = page.rows.filter((row) => {
        const id = row && typeof row === "object" && "id" in row ? String((row as { id: unknown }).id) : undefined;
        if (id === undefined) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      // Graph's bounds are whole seconds: entries outside the asked interval itself are not kept.
      const inside = fresh.filter((row) => {
        const created = Date.parse(String((row as { createdDateTime?: unknown } | null)?.createdDateTime ?? ""));
        return !Number.isFinite(created) || (created >= floorMs && created <= endMs);
      });
      const room = rowLimit - rowCount;
      const taken = inside.slice(0, Math.max(0, room));
      let pageOldest = oldestMs;
      for (const row of taken) {
        const created = Date.parse(String((row as { createdDateTime?: unknown } | null)?.createdDateTime ?? ""));
        if (!Number.isFinite(created)) continue;
        pageOldest = Math.min(pageOldest ?? created, created);
      }
      // Coverage is contiguous only while pages are newest first: an entry newer than one before it, on this page or
      // already committed, leaves the coverage where the committed pages put it, and the collection stops, not exact.
      // The whole eligible page is checked before it is cut to the room left, so an omitted entry is never covered.
      // Ties are expected.
      let newest = oldestMs;
      for (const row of inside) {
        const created = Date.parse(String((row as { createdDateTime?: unknown } | null)?.createdDateTime ?? ""));
        if (!Number.isFinite(created)) continue;
        if (newest !== undefined && created > newest) {
          throw new PageOrderError(`Page ${String((row as { createdDateTime?: unknown }).createdDateTime)} is newer than the ${newest === oldestMs ? "committed oldest" : "preceding"} entry ${new Date(newest).toISOString()}.`);
        }
        newest = created;
      }
      const over = inside.length > taken.length;
      const done = !page.nextLink && !over;
      // Newest first, so what was read reaches back to its oldest entry; the last page covers the floor. A read cut
      // early covers only what is after its oldest kept entry: entries sharing that instant may be on the next page,
      // or past the budget.
      const previous = record.coveredInterval;
      setCovered(done ? floorMs : pageOldest !== undefined ? pageOldest + 1 : previous ? Date.parse(previous.start) : endMs);
      try {
        write(taken);
      } catch (error) {
        // Nothing of this page was stored: the coverage stays what the committed rows cover.
        record.coveredInterval = previous;
        throw error;
      }
      rowCount += taken.length;
      oldestMs = pageOldest;
      input.onProgress?.({ rows: rowCount, ...(oldestMs !== undefined ? { oldestEntry: new Date(oldestMs).toISOString() } : {}) });
      if (over) return finish("row-budget");
      next = page.nextLink ? graphCacheRequestFromNextLink(page.nextLink, undefined) : undefined;
    }
    reachedRetentionLimit = floorMs === limitMs;
    // A retention line only when the asked whole days exceed it: a 30-day ask at 10:00 is not cut by a 30-day limit.
    const askedWholeDays = Math.floor((endMs - askedStartMs) / DAY_MS);
    return finish(reachedRetentionLimit && askedWholeDays > (input.knownRetentionDays ?? LONGEST_SIGN_IN_RETENTION_DAYS) ? "retention" : null);
  } catch (error) {
    if (input.signal?.aborted) {
      input.discard?.();
      throw error;
    }
    if (input.stop?.aborted) return finish("stopped");
    if (deadline.signal.aborted || now() - started >= timeLimit) return finish("time-budget");
    const { reason, copy } = liveCollectionErrorCopy(error, input.entraTier);
    return finish(reason, copy, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns the admin's Stop into a collection stop while a live collection
 * runs: the collection ends, and the answer shows what it covered as
 * partial. Outside a collection, Stop ends the turn as before.
 */
export class LiveCollectionStop {
  private readonly turn = new AbortController();
  private readonly collection = new AbortController();
  private running = 0;

  constructor(user: AbortSignal | undefined) {
    if (!user) return;
    const onAbort = () => {
      if (this.running > 0) this.collection.abort();
      else this.turn.abort(user.reason);
    };
    if (user.aborted) onAbort();
    else user.addEventListener("abort", onAbort, { once: true });
  }

  /** The signal the rest of the turn uses. */
  get turnSignal(): AbortSignal {
    return this.turn.signal;
  }

  /** Aborted when Stop came during a collection. */
  get stopSignal(): AbortSignal {
    return this.collection.signal;
  }

  async during<T>(work: () => Promise<T>): Promise<T> {
    this.running += 1;
    try {
      return await work();
    } finally {
      this.running -= 1;
    }
  }
}
