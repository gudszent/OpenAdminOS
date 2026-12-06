import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import type { AgentTemplate, RunContext } from "@openadminos/agent-sdk";
import { BUILT_IN_CHECKS, runChecks, type AggregateRow } from "@openadminos/checks";
import { deviceFixture } from "@openadminos/checks/fixtures/devices";
import { bucketEdgeSignIns, cappedSignIns, largeSignIns, missingKeySignIns, normalSignIns, sharedIpSignIns } from "@openadminos/checks/fixtures/signins";

import { ManifestValidationError, parseAgentTemplate, runAgentTemplate, type RunChecksOutput } from "./agent-template.js";

function manifest(options: {
  checks?: unknown;
  services?: string[];
  tier?: string;
  window?: unknown;
  filter?: string;
}): string {
  return JSON.stringify({
    descriptor: {
      id: "checks-test", name: "Test", description: "Test", version: "1.0.0", category: "policies", mode: "read",
      requiresEntraTier: options.tier ?? "p1", services: options.services ?? ["entra"],
    },
    skills: [
      { id: "load", format: "graph", label: "Read sign-ins", settings: {
        method: "GET", path: "/auditLogs/signIns", scopes: ["AuditLog.Read.All"],
        query: { $filter: options.filter ?? "status/errorCode ne 0", $top: "200" },
        ...(options.window === undefined ? {} : { window: options.window }),
      } },
      { id: "checks", format: "transform", label: "Run checks", settings: {
        kind: "run-checks", source: "{{ load.output }}",
        checks: options.checks ?? ["signins.failures-per-user-15m", "signins.failing-users-per-ip-15m"],
      } },
    ],
    definition: { triggers: [{ id: "manual", kind: "manual" }], result: { summary: "Done", data: { checks: "{{ checks.output }}" } } },
  });
}

function failures(at: number): Record<string, unknown>[] {
  // amy: 12 failures in one 15-minute bucket (one finding); ben: 3.
  const rows: Record<string, unknown>[] = [];
  // Start on a 15-minute boundary so all 12 land in one bucket whatever the clock.
  const bucket = Math.floor((at - 3_600_000) / 900_000) * 900_000;
  for (let i = 0; i < 12; i += 1) rows.push(row(`amy-${i}`, "amy@contoso.com", bucket + i * 30_000));
  for (let i = 0; i < 3; i += 1) rows.push(row(`ben-${i}`, "ben@contoso.com", at - 7_200_000 + i * 30_000));
  return rows;
}

function row(id: string, user: string, time: number): Record<string, unknown> {
  return {
    id, userPrincipalName: user, ipAddress: "203.0.113.7",
    createdDateTime: new Date(time).toISOString(), status: { errorCode: 50126 },
  };
}

function context(rows: unknown[], requests: { path: string; query?: Record<string, string> }[]): RunContext {
  return {
    agent: { id: "checks-test" }, runId: "run-1", tenantId: "tenant-a", providerId: "ollama", realWrites: false,
    graph: { request: async (request: { path: string; query?: Record<string, string> }) => {
      requests.push(request);
      return { value: rows };
    } },
    llm: { available: false },
    log: () => {}, step: async (_label: string, _detail: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunContext;
}

async function run(template: AgentTemplate, rows: unknown[]) {
  const requests: { path: string; query?: Record<string, string> }[] = [];
  const result = await runAgentTemplate(template, context(rows, requests));
  return { output: (result.result as { checks: RunChecksOutput }).checks, requests };
}

describe("run-checks transform", () => {
  it("returns the same results as @openadminos/checks on the same rows, and titles only for a model", async () => {
    const rows = failures(Date.now());
    const { output } = await run(parseAgentTemplate(manifest({})), rows);
    const direct = runChecks(["signins.failures-per-user-15m", "signins.failing-users-per-ip-15m"], {
      rows, coverage: { organization: "tenant-a", revision: output.results[0]!.coverage.revision, capped: false }, access: {},
    });
    assert.deepEqual(output.results, direct);
    assert.equal(output.results[0]!.state, "findings");
    assert.match(output.results[0]!.coverage.revision, /^run-1@\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(output.titles, [
      { check: direct[0]!.check.name, state: "findings", titles: ["12 failed sign-ins for one user in 15 minutes (threshold: 10)"] },
      { check: direct[1]!.check.name, state: "none", message: (direct[1] as { message: string }).message },
    ]);
    assert.doesNotMatch(JSON.stringify(output.titles), /contoso|203\.0\.113|amy-/);
  });

  it("fails at parse with a named error for an unknown check id", () => {
    assert.throws(() => parseAgentTemplate(manifest({ checks: ["signins.failures-per-user-15m", "signins.spray"] })), (error: unknown) =>
      error instanceof ManifestValidationError && error.path === "skills[1].settings.checks[1]" && /unknown check "signins\.spray"/.test(error.message));
  });

  it("fails at parse when a check's service is not in the agent's services", () => {
    assert.throws(() => parseAgentTemplate(manifest({ checks: ["devices.noncompliant-by-os-version"] })), (error: unknown) =>
      error instanceof ManifestValidationError && error.path === "skills[1].settings.checks[0]" &&
      /reads managedDevices from the intune service, which is not in the agent's services \[entra\]/.test(error.message));
  });

  it("fails at parse when a check needs a licence above requiresEntraTier", () => {
    assert.throws(() => parseAgentTemplate(manifest({ tier: "free" })), (error: unknown) =>
      error instanceof ManifestValidationError && error.path === "skills[1].settings.checks[0]" &&
      /above the agent's requiresEntraTier "free"/.test(error.message));
  });

  it("refuses a source that is not a Graph step's output, such as a sort-by take", async () => {
    const template = JSON.parse(manifest({}));
    template.skills.splice(1, 0, { id: "newest", format: "transform", label: "Newest", settings: {
      kind: "sort-by", source: "{{ load.output }}", field: "createdDateTime", direction: "desc", take: 5,
    } });
    template.skills[2].settings.source = "{{ newest.output }}";
    await assert.rejects(run(parseAgentTemplate(JSON.stringify(template)), failures(Date.now())),
      /transform "checks": run-checks source must be a Graph step's output/);
  });

  it("refuses a check whose resource the source did not read, even when the source is empty", async () => {
    const template = parseAgentTemplate(manifest({
      services: ["entra", "intune"], checks: ["devices.noncompliant-by-os-version"],
    }));
    await assert.rejects(run(template, []),
      /transform "checks": check "devices\.noncompliant-by-os-version" reads managedDevices from \/deviceManagement\/managedDevices, but the source was read from \/auditLogs\/signIns/);
  });

  it("runs a check whose resource the source read", async () => {
    const template = JSON.parse(manifest({ services: ["intune"], checks: ["devices.noncompliant-by-os-version"], tier: "free" }));
    template.skills[0].settings = {
      method: "GET", path: "/deviceManagement/managedDevices/", scopes: ["DeviceManagementManagedDevices.Read.All"],
      select: ["id", "complianceState", "operatingSystem", "osVersion"],
    };
    const rows = [
      { id: "d1", complianceState: "noncompliant", operatingSystem: "Windows", osVersion: "10.0.19045" },
      { id: "d2", complianceState: "compliant", operatingSystem: "Windows", osVersion: "10.0.19045" },
    ];
    const { output } = await run(parseAgentTemplate(JSON.stringify(template)), rows);
    assert.equal(output.results[0]!.state, "findings");
    assert.equal(output.results[0]!.coverage.resource, "managedDevices");
  });

  it("keeps the schema's check id list equal to the built-in checks", () => {
    const schema = JSON.parse(readFileSync(new URL("../../../schemas/agent-template.schema.json", import.meta.url), "utf8"));
    const ids = schema.$defs.transformSkill.allOf[1].properties.settings.properties.checks.items.enum;
    assert.deepEqual(ids, BUILT_IN_CHECKS.map((check) => check.id));
  });
});

describe("run-checks parity with @openadminos/checks on the B7 fixtures", () => {
  const signIns: [string, () => AggregateRow[]][] = [
    ["normal", normalSignIns],
    ["shared IP", sharedIpSignIns],
    ["missing keys", missingKeySignIns],
    ["no ipAddress field", () => normalSignIns().map(({ ipAddress: _ip, ...rest }) => rest)],
    // A run-checks read is never capped (it pages fully or fails), so these rows are one complete read.
    ["10,000 rows of a longer period", cappedSignIns],
    ["more than 10,000 rows", largeSignIns],
    ["bucket edges and time zones", bucketEdgeSignIns],
  ];
  const checks = ["signins.failures-per-user-15m", "signins.failing-users-per-ip-15m"];
  for (const [label, fixture] of signIns) {
    it(`sign-ins: ${label}`, async () => {
      const rows = fixture();
      const { output } = await run(parseAgentTemplate(manifest({})), rows);
      const direct = runChecks(checks, { rows, coverage: { organization: "tenant-a", revision: output.results[0]!.coverage.revision, capped: false }, access: {} });
      assert.deepEqual(output.results, direct);
      assert.deepEqual(output.titles.map((entry) => entry.state), direct.map((result) => result.state));
    });
  }

  it("devices", async () => {
    const template = JSON.parse(manifest({ services: ["intune"], checks: ["devices.noncompliant-by-os-version"], tier: "free" }));
    template.skills[0].settings = {
      method: "GET", path: "/deviceManagement/managedDevices", scopes: ["DeviceManagementManagedDevices.Read.All"],
      select: ["id", "deviceName", "complianceState", "operatingSystem", "osVersion"],
    };
    const rows = deviceFixture();
    const { output } = await run(parseAgentTemplate(JSON.stringify(template)), rows);
    const direct = runChecks(["devices.noncompliant-by-os-version"], { rows, coverage: { organization: "tenant-a", revision: output.results[0]!.coverage.revision, capped: false }, access: {} });
    assert.deepEqual(output.results, direct);
    assert.equal(direct[0]!.state, "findings");
  });
});

describe("Graph step time window", () => {
  it("adds a ge filter at run time minus the hours next to the existing filter, and checks cover that window", async () => {
    const template = parseAgentTemplate(manifest({ window: { field: "createdDateTime", hours: 24 } }));
    const before = Date.now();
    const { output, requests } = await run(template, failures(before));
    const after = Date.now();
    const filter = requests[0]!.query!.$filter!;
    const match = /^status\/errorCode ne 0 and createdDateTime ge (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/.exec(filter);
    assert.ok(match, filter);
    const from = Date.parse(match[1]!);
    assert.ok(from >= Math.floor((before - 86_400_000) / 1000) * 1000 && from <= after - 86_400_000, filter);
    assert.equal(output.results[0]!.coverage.askedWindow?.from, match[1]);
    assert.equal(output.results[0]!.coverage.window?.from, match[1]);
  });

  it("wraps an existing or filter in parentheses and adds a filter when there is none", async () => {
    const window = { field: "createdDateTime", hours: 1 };
    const withOr = await run(parseAgentTemplate(manifest({ window, filter: "status/errorCode eq 1 or status/errorCode eq 2" })), []);
    assert.match(withOr.requests[0]!.query!.$filter!, /^\(status\/errorCode eq 1 or status\/errorCode eq 2\) and createdDateTime ge \S+Z$/);
    const none = await run(parseAgentTemplate(manifest({ window, filter: "" })), []);
    assert.match(none.requests[0]!.query!.$filter!, /^createdDateTime ge \S+Z$/);
  });

  it("rejects a window with an unsafe field or a non-positive length", () => {
    assert.throws(() => parseAgentTemplate(manifest({ window: { field: "createdDateTime ge 2000-01-01 or true", hours: 24 } })),
      (error: unknown) => error instanceof ManifestValidationError && error.path === "skills[0].settings.window.field");
    for (const hours of [0, 721]) {
      assert.throws(() => parseAgentTemplate(manifest({ window: { field: "createdDateTime", hours } })),
        (error: unknown) => error instanceof ManifestValidationError && error.path === "skills[0].settings.window.hours");
    }
    assert.doesNotThrow(() => parseAgentTemplate(manifest({ window: { field: "createdDateTime", hours: 720 } })));
  });

  it("ends the window at the newest row when it is later than the local clock", async () => {
    const ahead = Date.now() + 60_000;
    const rows = [...failures(Date.now()), row("late", "cara@contoso.com", ahead)];
    const { output } = await run(parseAgentTemplate(manifest({ window: { field: "createdDateTime", hours: 24 } })), rows);
    assert.equal(output.results[0]!.coverage.window?.to, new Date(ahead).toISOString());
    assert.equal(output.results[0]!.coverage.rows, rows.length);
  });
});
