import type { GraphRequestPacing } from "@openadminos/agent-sdk";

/**
 * Microsoft documents a reporting-API limit of five requests per ten
 * seconds per tenant for /auditLogs/*. Cache refresh and live collection
 * share one pacer per tenant so together they stay under it.
 */
export const REPORT_PACER_LIMIT = 5;
export const REPORT_PACER_WINDOW_MS = 10_000;
/**
 * Several requests in flight can each come back with a 429 for the same
 * cooldown. An extension shorter than this is the same cooldown and is
 * not reported again.
 */
const SAME_COOLDOWN_MS = 1_000;
/** Longest delay setTimeout honours; a longer one fires after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** A waiting caller learns that Microsoft is limiting requests. */
export interface ReportThrottleEvent {
  retryAfterMs: number;
  /** Clock time when attempts resume. */
  until: number;
}

export interface ReportPacerClock {
  now(): number;
  /** Waits `ms`; rejects with the signal's reason when it aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const systemClock: ReportPacerClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

/**
 * Paces every attempt of the tenant's reporting-API requests: at most
 * `limit` attempts in any `windowMs`, and none while a 429 cooldown runs.
 */
export class ReportPacer {
  private readonly sent: number[] = [];
  private cooldownUntil = 0;

  constructor(
    private readonly clock: ReportPacerClock = systemClock,
    private readonly limit = REPORT_PACER_LIMIT,
    private readonly windowMs = REPORT_PACER_WINDOW_MS,
  ) {}

  /**
   * The attempt boundary for one caller's requests. `onThrottled` hears
   * each cooldown once, when one of this caller's attempts has to wait
   * for it; extensions under a second by later 429s are not repeated.
   */
  pacing(onThrottled?: (event: ReportThrottleEvent) => void): GraphRequestPacing {
    let reportedUntil = 0;
    return {
      beforeAttempt: async (signal) => {
        while (true) {
          signal?.throwIfAborted();
          const now = this.clock.now();
          while (this.sent.length > 0 && this.sent[0]! <= now - this.windowMs) this.sent.shift();
          if (this.cooldownUntil > now && this.cooldownUntil >= reportedUntil + SAME_COOLDOWN_MS) {
            reportedUntil = this.cooldownUntil;
            onThrottled?.({ retryAfterMs: this.cooldownUntil - now, until: this.cooldownUntil });
          }
          const windowWait = this.sent.length < this.limit ? 0 : this.sent[0]! + this.windowMs - now;
          const wait = Math.max(this.cooldownUntil - now, windowWait);
          if (wait <= 0) {
            this.sent.push(now);
            return;
          }
          // Re-check after waking: another caller may have taken the slot,
          // a new 429 may have extended the cooldown, or a wait longer than
          // one timer allows still has time left.
          await this.clock.sleep(Math.min(wait, MAX_TIMER_MS), signal);
        }
      },
      onThrottled: (retryAfterMs) => {
        this.cooldownUntil = Math.max(this.cooldownUntil, this.clock.now() + retryAfterMs);
      },
    };
  }
}

/** True for paths the reporting-API limit covers. */
export function isReportPath(path: string): boolean {
  return path.startsWith("/auditLogs/");
}
