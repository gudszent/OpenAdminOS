// Measures Checks runtime and memory (plan item B8). Not a test and not in
// the test glob. Synthetic rows only: no tenant data, no network, no model.
//
//   node --import tsx packages/checks/scripts/measure.ts --rows 10000,100000 [--runs 5] [--scenarios a,b] [--built]
//
// Each scenario runs in a fresh child process per run, so peak RSS belongs
// to that scenario alone. Stores are seeded once per row count in a temp
// directory that is removed at the end. Reported per scenario: median wall
// time of the measured call (projection drained synchronously plus the
// checks), the longest single synchronous call, the peak RSS increase over
// the child's baseline after setup (sampled every millisecond from a worker
// thread; the largest over all runs), and the heap still in use right after
// the call, before any forced collection. The worker-* scenarios run Chat's
// path since B8b (projection and checks in a worker thread, checks-thread.ts):
// for them "longest sync" is the longest main-thread event-loop stall during
// the call, sampled by a 1 ms timer, and RSS includes the worker's heap.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { BUILT_IN_CHECKS, runCheck, type AggregateRow, type CheckResult } from "../src/index.js";

const TENANT = "tenant-bench";
const CONVERSATION = "chat_bench";
const MESSAGE = "msg_bench";
const END = Date.parse("2026-12-06T00:00:00.000Z");
const DAYS = 7;
const SIGNIN_CHECKS = BUILT_IN_CHECKS.filter((check) => check.resource === "signIns");
const DEVICE_CHECKS = BUILT_IN_CHECKS.filter((check) => check.resource === "managedDevices");
const SCENARIOS = [
  "memory-signins", "memory-devices", "cache-signins", "cache-devices", "answer-signins", "run-checks-transform",
  "worker-cache-signins", "worker-cache-devices", "worker-answer-signins",
] as const;
type Scenario = (typeof SCENARIOS)[number];

/** Deterministic PRNG (mulberry32), so every run sees the same rows. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ERROR_CODES = [50126, 50053, 50074, 53003, 500121, 50076];
const APPS = ["Microsoft Teams", "Office 365 Exchange Online", "Microsoft Edge", "Azure Portal", "SharePoint Online", "Microsoft Authenticator"];

/**
 * Sign-ins as Graph returns them (about 1.5 KB each), newest first, over 7
 * days: N/20 users (at least 2,000), N/5 IPs, about 20 % failed, 1 % without
 * ipAddress. Per 10,000 rows, 5 users fail 12 times and 5 IPs see 10 failing
 * users inside one 15-minute bucket, so findings exist at every size.
 */
function signInRows(count: number): Record<string, unknown>[] {
  const next = random(count);
  const users = Math.max(2_000, Math.floor(count / 20));
  const ips = Math.max(500, Math.floor(count / 5));
  const clusters = Math.max(1, Math.floor(count / 2_000));
  const rows: Record<string, unknown>[] = [];
  const add = (user: number, ip: number | null, time: number, errorCode: number) => {
    const index = rows.length;
    const row: Record<string, unknown> = {
      id: `${index.toString(16).padStart(8, "0")}-5f2a-4c1e-9b7d-${(index * 7919).toString(16).padStart(12, "0")}`,
      createdDateTime: new Date(time).toISOString(),
      userDisplayName: `Bench User ${user}`,
      userPrincipalName: `user${user}@bench.example`,
      userId: `00000000-0000-4000-8000-${user.toString(16).padStart(12, "0")}`,
      appId: "00000002-0000-0ff1-ce00-000000000000",
      appDisplayName: APPS[user % APPS.length],
      clientAppUsed: "Browser",
      correlationId: `c0ffee00-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
      conditionalAccessStatus: errorCode === 0 ? "success" : "failure",
      isInteractive: true,
      riskDetail: "none",
      riskLevelAggregated: "none",
      riskLevelDuringSignIn: "none",
      riskState: "none",
      resourceDisplayName: "Microsoft Graph",
      status: { errorCode, failureReason: errorCode === 0 ? null : "Invalid username or password.", additionalDetails: null },
      deviceDetail: { deviceId: "", displayName: null, operatingSystem: "Windows10", browser: "Edge 131.0.0", isCompliant: false, isManaged: false, trustType: null },
      location: { city: "Budapest", state: "Budapest", countryOrRegion: "HU", geoCoordinates: { altitude: null, latitude: 47.5, longitude: 19.04 } },
      appliedConditionalAccessPolicies: Array.from({ length: 4 }, (_, policy) => ({
        id: `policy-${policy}`, displayName: `Bench policy ${policy}`, enforcedGrantControls: ["Mfa"], enforcedSessionControls: [], result: "notApplied",
      })),
    };
    if (ip !== null) row.ipAddress = `10.${(ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`;
    rows.push(row);
  };
  const span = DAYS * 86_400_000;
  const bucket = 900_000;
  for (let cluster = 0; cluster < clusters; cluster += 1) {
    const start = Math.floor((END - next() * span) / bucket) * bucket;
    if (cluster % 2 === 0) {
      const user = Math.floor(next() * users);
      for (let attempt = 0; attempt < 12; attempt += 1) add(user, Math.floor(next() * ips), start + attempt * 30_000, 50126);
    } else {
      const ip = Math.floor(next() * ips);
      for (let user = 0; user < 10; user += 1) add(Math.floor(next() * users), ip, start + user * 30_000, 50053);
    }
  }
  while (rows.length < count) {
    const failed = next() < 0.2;
    add(
      Math.floor(next() * users),
      next() < 0.01 ? null : Math.floor(next() * ips),
      END - Math.floor(next() * span),
      failed ? ERROR_CODES[Math.floor(next() * ERROR_CODES.length)]! : 0,
    );
  }
  return rows.sort((a, b) => String(b.createdDateTime).localeCompare(String(a.createdDateTime)));
}

/**
 * Managed devices (about 0.8 KB each): Windows, iOS, Android and macOS over
 * about 240 OS versions, 15 % non-compliant, 1 % without osVersion.
 */
function deviceRows(count: number): Record<string, unknown>[] {
  const next = random(count + 1);
  const version = (os: string): string => {
    const pick = Math.floor(next() * (os === "Windows" ? 150 : os === "iOS" ? 40 : 30));
    if (os === "Windows") return `10.0.${pick % 2 === 0 ? 19045 : 22631}.${4000 + pick}`;
    if (os === "iOS") return `17.${pick % 8}.${Math.floor(pick / 8)}`;
    if (os === "Android") return `${12 + (pick % 4)}.0.${pick}`;
    return `14.${pick % 7}.${Math.floor(pick / 7)}`;
  };
  return Array.from({ length: count }, (_, index) => {
    const roll = next();
    const os = roll < 0.6 ? "Windows" : roll < 0.8 ? "iOS" : roll < 0.95 ? "Android" : "macOS";
    const state = next();
    const row: Record<string, unknown> = {
      id: `${index.toString(16).padStart(8, "0")}-1d3e-4a5b-8c6d-${(index * 104729).toString(16).padStart(12, "0")}`,
      deviceName: `BENCH-${os.toUpperCase()}-${index}`,
      userPrincipalName: `user${index % 5_000}@bench.example`,
      managedDeviceOwnerType: "company",
      enrolledDateTime: new Date(END - index * 60_000).toISOString(),
      lastSyncDateTime: new Date(END - Math.floor(next() * 30 * 86_400_000)).toISOString(),
      operatingSystem: os,
      complianceState: state < 0.15 ? "noncompliant" : state < 0.2 ? "inGracePeriod" : "compliant",
      jailBroken: "False",
      managementAgent: "mdm",
      azureADRegistered: true,
      deviceEnrollmentType: "windowsAzureADJoin",
      model: "Bench Model",
      manufacturer: "Bench Manufacturer",
      serialNumber: `SN${index.toString(36).toUpperCase().padStart(10, "0")}`,
      isEncrypted: true,
      totalStorageSpaceInBytes: 256_000_000_000,
      freeStorageSpaceInBytes: 100_000_000_000,
    };
    if (next() >= 0.01) row.osVersion = version(os);
    return row;
  });
}

/** Every field the given checks read. */
function fieldsOf(checks: typeof BUILT_IN_CHECKS): string[] {
  return [...new Set(checks.flatMap((check) => [...check.requiredFields, ...(check.evidenceSplitField ? [check.evidenceSplitField] : [])]))];
}

interface ChildResult {
  scenario: Scenario;
  rows: number;
  wallMs: number;
  /** Projection (store scenarios) and each check, in call order; each one synchronous. */
  phases: Record<string, number>;
  longestSyncMs: number;
  peakRssDeltaMb: number;
  heapDeltaMb: number;
  findings: Record<string, number | string>;
}

const MB = 1024 * 1024;

/**
 * Samples process RSS every millisecond from a worker thread, which keeps
 * running while the main thread is blocked in a synchronous call.
 */
async function rssSampler(): Promise<{ peak: () => number; stop: () => Promise<number> }> {
  const shared = new Float64Array(new SharedArrayBuffer(16));
  const worker = new Worker(
    `const { workerData } = require("node:worker_threads");
     const view = new Float64Array(workerData);
     const pause = new Int32Array(new SharedArrayBuffer(4));
     view[1] = 1;
     while (view[1] === 1) {
       const rss = process.memoryUsage.rss();
       if (rss > view[0]) view[0] = rss;
       Atomics.wait(pause, 0, 0, 1);
     }`,
    { eval: true, workerData: shared.buffer },
  );
  while (shared[1] !== 1) await new Promise((resolve) => setTimeout(resolve, 1));
  return {
    peak: () => shared[0]!,
    stop: async () => {
      shared[1] = 0;
      await worker.terminate();
      return shared[0]!;
    },
  };
}

async function child(scenario: Scenario, count: number, dbPath: string): Promise<ChildResult> {
  const { IntelligenceSqliteStore } = await import("../../../apps/desktop/electron/intune-chat/sqlite-store.js");
  const { parseAgentTemplate, runAgentTemplate } = await import("../../runtime/src/agent-template.js");
  const store = scenario.startsWith("cache") || scenario.startsWith("answer") ? new IntelligenceSqliteStore(dbPath) : undefined;
  const input = scenario === "memory-signins" || scenario === "run-checks-transform" ? signInRows(count)
    : scenario === "memory-devices" ? deviceRows(count)
    : undefined;
  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  gc?.();
  const sampler = await rssSampler();
  const baselineRss = Math.max(process.memoryUsage().rss, sampler.peak());
  const baselineHeap = process.memoryUsage().heapUsed;
  const phases: Record<string, number> = {};
  const timed = <T>(name: string, run: () => T): T => {
    const start = performance.now();
    const value = run();
    phases[name] = performance.now() - start;
    return value;
  };
  const checkAll = (checks: typeof BUILT_IN_CHECKS, rows: readonly AggregateRow[]): CheckResult[] =>
    checks.map((check) => timed(check.id, () => runCheck(check, { rows, coverage: { organization: TENANT, revision: "bench", capped: false }, access: {} })));

  let results: CheckResult[] = [];
  let stall: (() => number) | undefined;
  const start = performance.now();
  if (scenario.startsWith("worker-")) {
    // --built: the worker the app ships (dist-electron, after `npm run build:electron -w @openadminos/desktop`), not the .ts source through tsx.
    const { checksInWorker } = (process.env.CHECKS_MEASURE_BUILT === "1"
      ? await import("../../../apps/desktop/dist-electron/electron/intune-chat/checks-thread.js" as string)
      : await import("../../../apps/desktop/electron/intune-chat/checks-thread.js")) as typeof import("../../../apps/desktop/electron/intune-chat/checks-thread.js");
    const signins = scenario !== "worker-cache-devices";
    const checks = signins ? SIGNIN_CHECKS : DEVICE_CHECKS;
    // The main thread's longest gap between 1 ms timer ticks while the worker runs.
    let last = performance.now();
    let longest = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    stall = () => longest;
    const outcome = await checksInWorker(dbPath, {
      projection: {
        source: scenario === "worker-answer-signins"
          ? { kind: "answer", tenantId: TENANT, conversationId: CONVERSATION, messageId: MESSAGE }
          : { kind: "cache", tenantId: TENANT, resource: signins ? "signIns" : "managedDevices" },
        fields: fieldsOf(checks),
      },
      checks: checks.map((check) => check.id),
      coverage: { organization: TENANT, revision: "bench", capped: false },
      access: {},
    });
    longest = Math.max(longest, performance.now() - last);
    clearInterval(ticker);
    if (outcome.kind !== "evaluated") throw new Error("The seeded answer rows are gone or expired.");
    if (outcome.rowCount !== count) throw new Error(`Expected ${count} rows, read ${outcome.rowCount}.`);
    phases.worker = performance.now() - start;
    results = outcome.results;
  } else if (scenario === "memory-signins") results = checkAll(SIGNIN_CHECKS, input!);
  else if (scenario === "memory-devices") results = checkAll(DEVICE_CHECKS, input!);
  else if (scenario === "cache-signins" || scenario === "cache-devices") {
    const signins = scenario === "cache-signins";
    const checks = signins ? SIGNIN_CHECKS : DEVICE_CHECKS;
    const rows = timed("projectRows", () => [...store!.projectRows({
      source: { kind: "cache", tenantId: TENANT, resource: signins ? "signIns" : "managedDevices" },
      fields: fieldsOf(checks),
    })]);
    results = checkAll(checks, rows);
  } else if (scenario === "answer-signins") {
    const rows = timed("projectRows", () => {
      const iterator = store!.projectRows({ source: { kind: "answer", tenantId: TENANT, conversationId: CONVERSATION, messageId: MESSAGE }, fields: fieldsOf(SIGNIN_CHECKS) });
      if (!iterator) throw new Error("The seeded answer rows are gone or expired.");
      return [...iterator];
    });
    if (rows.length !== count) throw new Error(`Expected ${count} answer rows, read ${rows.length}.`);
    results = checkAll(SIGNIN_CHECKS, rows);
  } else {
    const template = parseAgentTemplate(JSON.stringify({
      descriptor: { id: "bench", name: "Bench", description: "Bench", version: "1.0.0", category: "policies", mode: "read", requiresEntraTier: "p1", services: ["entra"] },
      skills: [
        { id: "load", format: "graph", label: "Read sign-ins", settings: { method: "GET", path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"] } },
        { id: "checks", format: "transform", label: "Run checks", settings: { kind: "run-checks", source: "{{ load.output }}", checks: SIGNIN_CHECKS.map((check) => check.id) } },
      ],
      definition: { triggers: [{ id: "manual", kind: "manual" }], result: { summary: "Done", data: { checks: "{{ checks.output }}" } } },
    }));
    const context = {
      agent: { id: "bench" }, runId: "bench", tenantId: TENANT, providerId: "ollama", realWrites: false,
      graph: { request: async () => ({ value: input }) },
      llm: { available: false },
      log: () => {},
      // The transform step is one synchronous call; its time is the longest block.
      step: async (label: string, _detail: string, run: () => Promise<unknown>) => {
        const begin = performance.now();
        const value = await run();
        phases[label] = performance.now() - begin;
        return value;
      },
    };
    const run = await runAgentTemplate(template, context as never);
    results = (run.result as { checks: { results: CheckResult[] } }).checks.results;
  }
  const wallMs = performance.now() - start;
  const heapDeltaMb = (process.memoryUsage().heapUsed - baselineHeap) / MB;
  const peakRssDeltaMb = Math.max(0, (await sampler.stop()) - baselineRss) / MB;
  store?.close();
  const findings = Object.fromEntries(results.map((result) => [result.check.id, result.state === "findings" ? result.findings.length : result.state]));
  const syncPhases = stall ? { stall: stall() } : scenario === "run-checks-transform" ? { "Run checks": phases["Run checks"] ?? wallMs } : phases;
  return { scenario, rows: count, wallMs, phases, longestSyncMs: Math.max(...Object.values(syncPhases)), peakRssDeltaMb, heapDeltaMb, findings };
}

async function seed(count: number, dir: string): Promise<string> {
  const { IntelligenceSqliteStore } = await import("../../../apps/desktop/electron/intune-chat/sqlite-store.js");
  const dbPath = join(dir, `bench-${count}.db`);
  const store = new IntelligenceSqliteStore(dbPath);
  try {
    const now = new Date().toISOString();
    const signIns = signInRows(count);
    store.replaceGraphResources({ tenantId: TENANT, resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: now, rows: signIns });
    store.replaceGraphResources({ tenantId: TENANT, resource: "managedDevices", label: "Managed devices", scopeSet: ["DeviceManagementManagedDevices.Read.All"], refreshedAt: now, rows: deviceRows(count) });
    store.createConversation({ id: CONVERSATION, title: "Bench", tenantId: TENANT, now });
    const record = {
      askedInterval: { start: new Date(END - DAYS * 86_400_000).toISOString(), end: new Date(END).toISOString() },
      coveredInterval: { start: new Date(END - DAYS * 86_400_000).toISOString(), end: new Date(END).toISOString() },
      knownRetentionDays: 30,
      stopReason: null,
      interactiveOnly: true,
    };
    for (let offset = 0; offset < signIns.length; offset += 5_000) {
      store.appendChatAnswerRows({ conversationId: CONVERSATION, messageId: MESSAGE, tenantId: TENANT, resource: "signIns", record, collectedAt: now, rows: signIns.slice(offset, offset + 5_000) });
    }
  } finally {
    store.close();
  }
  return dbPath;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "--child") {
    const result = await child(args[1] as Scenario, Number(args[2]), args[3]!);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const option = (name: string, fallback: string) => {
    const at = args.indexOf(name);
    return at >= 0 && args[at + 1] ? args[at + 1]! : fallback;
  };
  const counts = option("--rows", "10000,100000").split(",").map(Number);
  const runs = Number(option("--runs", "5"));
  const only = option("--scenarios", SCENARIOS.join(",")).split(",") as Scenario[];
  if (args.includes("--built")) process.env.CHECKS_MEASURE_BUILT = "1";
  console.log(`Node ${process.version}, ${cpus()[0]?.model ?? "unknown CPU"} (${cpus().length} cores), ${Math.round(totalmem() / 1024 ** 3)} GB, ${process.platform} ${process.arch}`);
  console.log(`Median of ${runs} runs, each in a fresh process. Peak RSS delta is the largest over the runs.\n`);
  const dir = mkdtempSync(join(tmpdir(), "openadminos-checks-bench-"));
  const cleanUp = () => rmSync(dir, { recursive: true, force: true });
  process.once("SIGINT", () => {
    cleanUp();
    process.exit(130);
  });
  const script = fileURLToPath(import.meta.url);
  try {
    for (const count of counts) {
      const seedStart = performance.now();
      const dbPath = await seed(count, dir);
      console.log(`${count} rows: seeded cache and answer rows in ${Math.round(performance.now() - seedStart)} ms`);
      for (const scenario of only) {
        const samples: ChildResult[] = [];
        for (let index = 0; index < runs; index += 1) {
          const output = execFileSync(process.execPath, ["--expose-gc", ...process.execArgv, script, "--child", scenario, String(count), dbPath], {
            encoding: "utf8",
            maxBuffer: 16 * MB,
          });
          samples.push(JSON.parse(output.trim().split("\n").pop()!) as ChildResult);
        }
        const phases = Object.keys(samples[0]!.phases)
          .map((name) => `${name} ${median(samples.map((sample) => sample.phases[name] ?? 0)).toFixed(0)}`)
          .join(", ");
        console.log(
          `  ${scenario.padEnd(22)} wall ${median(samples.map((s) => s.wallMs)).toFixed(0).padStart(5)} ms`
          + `  longest sync ${median(samples.map((s) => s.longestSyncMs)).toFixed(0).padStart(5)} ms`
          + `  peak RSS +${Math.max(...samples.map((s) => s.peakRssDeltaMb)).toFixed(0)} MB`
          + `  heap +${median(samples.map((s) => s.heapDeltaMb)).toFixed(0)} MB`
          + `  [${phases}]  findings ${JSON.stringify(samples[0]!.findings)}`,
        );
      }
    }
  } finally {
    cleanUp();
  }
}

await main();
