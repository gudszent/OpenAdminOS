import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { GraphRequestInput, GraphRequestPacing, RunGraphApi } from "@openadminos/agent-sdk";
import { AppStateStore } from "../state.js";
import { fetchGraphCachePages } from "../state-helpers.js";
import { ReportPacer, type ReportPacerClock, type ReportThrottleEvent } from "./report-pacer.js";

/** Virtual time: sleeps resolve only when the test advances the clock. */
class FakeClock implements ReportPacerClock {
  time = 0;
  private timers: Array<{ at: number; resolve: () => void }> = [];

  now(): number {
    return this.time;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = { at: this.time + ms, resolve };
      this.timers.push(timer);
      signal?.addEventListener("abort", () => {
        this.timers = this.timers.filter((t) => t !== timer);
        reject(signal.reason);
      }, { once: true });
    });
  }

  /** Runs pending work and moves to each due timer in turn until `work` settles. */
  async runUntil(work: Promise<unknown>): Promise<void> {
    let settled = false;
    void work.finally(() => { settled = true; }).catch(() => {});
    while (!settled) {
      await flush();
      const next = this.timers.sort((a, b) => a.at - b.at)[0];
      if (!next) continue;
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.resolve();
    }
    await work;
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One caller's request as the adapter runs it: every attempt passes the pacing. */
async function send(
  pacing: GraphRequestPacing,
  attempt: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  for (;;) {
    await pacing.beforeAttempt(signal);
    const status = await attempt();
    if (status !== 429) return;
    pacing.onThrottled(30_000);
  }
}

it("lets at most five attempts through in ten seconds across callers", async () => {
  const clock = new FakeClock();
  const pacer = new ReportPacer(clock);
  const sentAt: number[] = [];
  const caller = async () => {
    const pacing = pacer.pacing();
    for (let i = 0; i < 5; i++) await send(pacing, async () => (sentAt.push(clock.now()), 200));
  };
  const done = Promise.all([caller(), caller()]);
  await clock.runUntil(done);
  assert.equal(sentAt.length, 10);
  assert.ok(sentAt[9]! - sentAt[0]! >= 10_000, `ten requests took ${sentAt[9]! - sentAt[0]!} ms`);
  for (let i = 5; i < sentAt.length; i++) assert.ok(sentAt[i]! - sentAt[i - 5]! >= 10_000);
});

it("holds refresh and live collection on one tenant through a 429 cooldown", async () => {
  const clock = new FakeClock();
  const pacer = new ReportPacer(clock);
  // A send is recorded when it leaves; its answer arrives a tick later.
  const sends: Array<{ caller: string; at: number; status?: number }> = [];
  let throttledAfter = -1;
  const attempt = (caller: string) => async () => {
    const sent: { caller: string; at: number; status?: number } = { caller, at: clock.now() };
    sends.push(sent);
    await flush();
    sent.status = throttledAfter < 0 ? 429 : 200;
    if (sent.status === 429) throttledAfter = sends.length;
    return sent.status;
  };
  const events: Record<string, ReportThrottleEvent[]> = { refresh: [], live: [] };
  const run = async (caller: "refresh" | "live") => {
    const pacing = pacer.pacing((event) => events[caller]!.push(event));
    for (let i = 0; i < 2; i++) await send(pacing, attempt(caller));
  };
  const done = Promise.all([run("refresh"), run("live")]);
  await clock.runUntil(done);

  const throttled = sends.find((s) => s.status === 429)!;
  const cooldownEnd = throttled.at + 30_000;
  const afterThrottle = sends.slice(throttledAfter);
  assert.ok(afterThrottle.length >= 3, "both callers sent again after the 429");
  assert.deepEqual(
    afterThrottle.filter((s) => s.at < cooldownEnd),
    [],
    "nothing is sent during the cooldown",
  );
  assert.equal(sends.filter((s) => s.caller === "refresh" && s.status === 200).length, 2);
  assert.equal(sends.filter((s) => s.caller === "live" && s.status === 200).length, 2);
  assert.equal(events.refresh!.length, 1);
  assert.equal(events.live!.length, 1);
  assert.equal(events.refresh![0]!.until, cooldownEnd);
  assert.equal(events.live![0]!.until, cooldownEnd);
});

it("reports one event per caller when several 429s land on one cooldown", async () => {
  const clock = new FakeClock();
  const pacer = new ReportPacer(clock);
  const sends: Array<{ caller: string; at: number }> = [];
  const events: Record<string, ReportThrottleEvent[]> = { a: [], b: [] };
  const run = async (caller: "a" | "b", answerAfterMs: number) => {
    let first = true;
    await send(pacer.pacing((event) => events[caller]!.push(event)), async () => {
      sends.push({ caller, at: clock.now() });
      await clock.sleep(answerAfterMs);
      const status = first ? 429 : 200;
      first = false;
      return status;
    });
  };
  // Both are in flight when the first 429 lands; the second extends the
  // cooldown by 200 ms.
  await clock.runUntil(Promise.all([run("a", 0), run("b", 200)]));
  assert.equal(events.a!.length, 1);
  assert.equal(events.b!.length, 1);
  assert.deepEqual(sends.slice(2).map((s) => s.at >= 30_200), [true, true]);
});

it("stops a caller waiting out a 429 at once, without another request", async () => {
  // Real clock: the abort must end a real 30-second wait.
  const pacer = new ReportPacer();
  const controller = new AbortController();
  let attempts = 0;
  const request = send(pacer.pacing(), async () => (attempts += 1, 429), controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stoppedAt = Date.now();
  controller.abort(new Error("Stopped"));
  await assert.rejects(request, /Stopped/);
  assert.ok(Date.now() - stoppedAt < 100);
  assert.equal(attempts, 1);
});

it("holds a cooldown longer than one timer allows without waking early, and Stop still ends it", async () => {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on("warning", onWarning);
  try {
    const pacer = new ReportPacer();
    const pacing = pacer.pacing();
    pacing.onThrottled(30 * 24 * 60 * 60 * 1000);
    const controller = new AbortController();
    let admitted = false;
    const held = pacing.beforeAttempt(controller.signal);
    void held.then(() => { admitted = true; }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(admitted, false);
    const stoppedAt = Date.now();
    controller.abort(new Error("Stopped"));
    await assert.rejects(held, /Stopped/);
    assert.ok(Date.now() - stoppedAt < 100);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.map((w) => w.name), []);
  } finally {
    process.off("warning", onWarning);
  }
});

it("paces /auditLogs/* pages, the nextLink page included, and nothing else", async () => {
  const seen: Array<{ path: string; paced: boolean }> = [];
  const graph = {
    request: async (input: GraphRequestInput) => {
      seen.push({ path: input.path, paced: input.pacing !== undefined });
      return input.query?.$skiptoken
        ? { value: [{ id: `${input.path}-2` }] }
        : { value: [{ id: `${input.path}-1` }], "@odata.nextLink": `https://graph.microsoft.com/beta${input.path}?$skiptoken=2` };
    },
  } as unknown as RunGraphApi;
  const pacing = new ReportPacer().pacing();
  await fetchGraphCachePages(graph, { path: "/auditLogs/signIns" }, undefined, true, undefined, pacing);
  await fetchGraphCachePages(graph, { path: "/users" }, undefined, true, undefined, pacing);
  assert.deepEqual(seen, [
    { path: "/auditLogs/signIns", paced: true },
    { path: "/auditLogs/signIns", paced: true },
    { path: "/users", paced: false },
    { path: "/users", paced: false },
  ]);
});

it("refresh paces sign-ins through one pacer per tenant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oaos-report-pacer-"));
  const filePath = join(dir, "state.json");
  await writeFile(filePath, JSON.stringify({
    activeProviderId: "ollama",
    tenants: [{ id: "tenant-1", displayName: "Test", homeAccountId: "test", username: "admin@example.invalid", addedAt: new Date().toISOString() }],
    activeTenantId: "tenant-1",
    installedAgents: [],
    runs: [],
  }));
  const pacings = new Map<string, GraphRequestPacing[]>();
  const graph = {
    request: async (input: GraphRequestInput) => {
      if (input.pacing) pacings.set(input.path, [...(pacings.get(input.path) ?? []), input.pacing]);
      else pacings.set(input.path, pacings.get(input.path) ?? []);
      return { value: [] };
    },
  } as unknown as RunGraphApi;
  const store = new AppStateStore({
    filePath,
    userDataPath: dir,
    statsApiUrl: "",
    tokenStore: { read: async () => "", write: async () => {} },
    graphFactory: () => graph,
  });
  try {
    await store.refreshGraphCache({ tenantId: "tenant-1", resources: ["signIns", "users"] });
    await store.refreshGraphCache({ tenantId: "tenant-1", resources: ["signIns"] });
    assert.deepEqual(pacings.get("/users"), []);
    const [first, second] = pacings.get("/auditLogs/signIns")!;
    assert.ok(first && second, "each refresh paced its sign-in request");
    // A 429 heard through the first refresh holds the second: one pacer.
    first.onThrottled(60_000);
    const controller = new AbortController();
    const held = second.beforeAttempt(controller.signal);
    let admitted = false;
    void held.then(() => { admitted = true; }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(admitted, false);
    controller.abort(new Error("Stopped"));
    await assert.rejects(held, /Stopped/);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
