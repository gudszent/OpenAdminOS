import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SERVICE_PARTS } from "@openadminos/agent-sdk";
import type { AggregateRow } from "./aggregate.js";
import {
  BUILT_IN_CHECKS,
  DEVICES_NONCOMPLIANT_BY_OS_VERSION,
  SIGNINS_FAILING_USERS_PER_IP_15M,
  SIGNINS_FAILURES_PER_USER_15M,
} from "./checks/index.js";
import { deviceFixture } from "./fixtures/devices.js";
import {
  CAP_ROWS,
  CAPPED_ASKED_WINDOW,
  LARGE_ROWS,
  NORMAL_WINDOW,
  SHARED_IP,
  bucketEdgeSignIns,
  cappedSignIns,
  largeSignIns,
  missingKeySignIns,
  normalSignIns,
  sharedIpSignIns,
  signInRow,
} from "./fixtures/signins.js";
import { partForResource } from "./gating.js";
import { runCheck, runChecks, type CheckResult, type CheckRunInput } from "./run.js";

const ALL_GRANTED = {} as const;

function input(rows: AggregateRow[], overrides: Partial<CheckRunInput["coverage"]> = {}, access: CheckRunInput["access"] = ALL_GRANTED): CheckRunInput {
  return {
    rows,
    coverage: { organization: "contoso.onmicrosoft.com", revision: "rev-1", window: NORMAL_WINDOW, capped: false, ...overrides },
    access,
  };
}

function scopesWithout(...partIds: string[]): string[] {
  return SERVICE_PARTS.filter((part) => !part.optional && !partIds.includes(part.id)).flatMap((part) =>
    part.scopes.map((scope) => `graph:${scope.name}`),
  );
}

function findings(result: CheckResult) {
  assert.equal(result.state, "findings", JSON.stringify(result));
  return result.state === "findings" ? result.findings : [];
}

describe("built-in check definitions", () => {
  it("have the decided ids, versions and a service part for their resource", () => {
    assert.deepEqual(
      BUILT_IN_CHECKS.map((check) => [check.id, check.version, partForResource(check.resource)?.id]),
      [
        ["signins.failures-per-user-15m", 1, "entra.signins"],
        ["signins.failing-users-per-ip-15m", 1, "entra.signins"],
        ["devices.noncompliant-by-os-version", 1, "intune.devices"],
      ],
    );
  });
});

describe("signins.failures-per-user-15m", () => {
  it("finds exactly one user over 10 failures in a 15-minute bucket, with the error-code split", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns()));
    const [finding, ...rest] = findings(result);
    assert.equal(rest.length, 0);
    assert.equal(finding?.title, "37 failed sign-ins for one user in 15 minutes (threshold: 10)");
    assert.deepEqual(finding?.key, { userPrincipalName: "amy@contoso.com" });
    assert.deepEqual(finding?.bucket, { from: "2026-12-01T10:00:00.000Z", to: "2026-12-01T10:15:00.000Z" });
    assert.deepEqual(finding?.measure, { name: "failedSignIns", value: 37 });
    assert.equal(finding?.threshold, 10);
    assert.equal(finding?.evidence.total, 37);
    assert.equal(finding?.evidence.ids.length, 20);
    assert.deepEqual(finding?.evidence.split, {
      field: "status.errorCode",
      values: [
        { value: 50126, rows: 24 },
        { value: 50053, rows: 13 },
      ],
    });
  });

  it("does not count a user's failures spread over two buckets together", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns()));
    assert.ok(findings(result).every((finding) => finding.key.userPrincipalName !== "cara@contoso.com"));
  });
});

describe("signins.failing-users-per-ip-15m", () => {
  it("reports a shared office IP factually, with the error-code split and no attack wording", () => {
    const rows = sharedIpSignIns();
    const result = runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(rows));
    const [finding, ...rest] = findings(result);
    assert.equal(rest.length, 0);
    assert.equal(finding?.title, "Failed sign-ins for 9 users from one IP in 15 minutes (threshold: 8)");
    assert.deepEqual(finding?.key, { ipAddress: SHARED_IP });
    assert.deepEqual(finding?.measures, { failingUsers: 9, failedSignIns: 13 });
    assert.deepEqual(finding?.evidence.split?.values, [
      { value: 50074, rows: 9 },
      { value: 50076, rows: 4 },
    ]);
    assert.equal(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(rows)).state, "none");
  });

  it("is none in the covered window for the normal fixture", () => {
    const result = runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(normalSignIns()));
    assert.equal(result.state, "none");
    assert.equal(
      result.state === "none" ? result.message : "",
      "None in the covered window (2026-12-01T00:00:00.000Z to 2026-12-02T00:00:00.000Z).",
    );
  });

  it("is not evaluated, naming the field, when the rows have no ipAddress", () => {
    const rows = normalSignIns().map(({ ipAddress: _ip, ...row }) => row);
    const result = runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(rows));
    assert.equal(result.state, "not-evaluated");
    if (result.state !== "not-evaluated") return;
    assert.equal(result.reason, "field-missing");
    assert.deepEqual(result.fields, ["ipAddress"]);
    assert.match(result.message, /no ipAddress field/);
    assert.match(result.recovery, /ipAddress/);
    // Check 1 does not need ipAddress and still runs on the same rows.
    assert.equal(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(rows)).state, "findings");
  });
});

describe("devices.noncompliant-by-os-version", () => {
  it("ranks every OS and version group with a non-compliant device, ties by key", () => {
    const result = runCheck(DEVICES_NONCOMPLIANT_BY_OS_VERSION, input(deviceFixture(), { window: undefined }));
    assert.deepEqual(
      findings(result).map((finding) => finding.title),
      [
        "14 non-compliant devices on Windows 10.0.19045 (threshold: 1)",
        "3 non-compliant devices on iOS 17.5.1 (threshold: 1)",
        "3 non-compliant devices on macOS 14.6 (threshold: 1)",
        "1 non-compliant device on Windows 10.0.22631 (threshold: 1)",
      ],
    );
    assert.deepEqual(findings(result)[0]?.key, { operatingSystem: "Windows", osVersion: "10.0.19045" });
    assert.equal(findings(result)[0]?.bucket, null);
    assert.equal(findings(result)[0]?.evidence.split, undefined);
    assert.deepEqual(result.state === "findings" ? result.setApart : [], [{ field: "osVersion", rows: 2 }]);
    assert.deepEqual(result.coverage, {
      organization: "contoso.onmicrosoft.com",
      service: "intune",
      part: "intune.devices",
      resource: "managedDevices",
      revision: "rev-1",
      window: null,
      askedWindow: null,
      rows: deviceFixture().length,
      rowsRead: deviceFixture().length,
      capped: false,
      interactiveOnly: null,
    });
  });

  it("is not evaluated when the device read was capped", () => {
    const result = runCheck(DEVICES_NONCOMPLIANT_BY_OS_VERSION, input(deviceFixture(), { window: undefined, capped: true }));
    assert.equal(result.state, "not-evaluated");
    assert.equal(result.state === "not-evaluated" ? result.reason : "", "capped");
  });
});

describe("missing keys", () => {
  it("sets rows without userPrincipalName or ipAddress apart and never groups them", () => {
    const rows = missingKeySignIns();
    const perUser = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(rows));
    assert.deepEqual(findings(perUser).map((finding) => finding.key.userPrincipalName), ["amy@contoso.com"]);
    assert.deepEqual(perUser.state === "findings" ? perUser.setApart : [], [{ field: "userPrincipalName", rows: 12 }]);

    const perIp = runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(rows));
    assert.equal(perIp.state, "none");
    assert.deepEqual(perIp.state === "none" ? perIp.setApart : [], [
      { field: "ipAddress", rows: 3 },
      { field: "userPrincipalName", rows: 12 },
    ]);
  });
});

describe("more than 10,000 rows", () => {
  it("finds exactly the planted groups in 12,000 rows and sets absent key fields apart", () => {
    const rows = largeSignIns();
    assert.equal(rows.length, LARGE_ROWS);
    const [perUser, perIp] = runChecks([SIGNINS_FAILURES_PER_USER_15M, SIGNINS_FAILING_USERS_PER_IP_15M], input(rows, { window: undefined }));
    assert.deepEqual(findings(perUser!).map((finding) => [finding.title, finding.key, finding.bucket?.from, finding.evidence.split?.values]), [
      ["12 failed sign-ins for one user in 15 minutes (threshold: 10)", { userPrincipalName: "lee@contoso.com" }, "2026-12-01T06:00:00.000Z", [{ value: 50126, rows: 8 }, { value: 50053, rows: 4 }]],
    ]);
    assert.deepEqual(perUser!.state === "findings" ? perUser!.setApart : [], [{ field: "userPrincipalName", rows: 5 }]);
    assert.deepEqual(findings(perIp!).map((finding) => [finding.title, finding.key, finding.bucket?.from, finding.measures]), [
      ["Failed sign-ins for 8 users from one IP in 15 minutes (threshold: 8)", { ipAddress: "198.51.100.20" }, "2026-12-01T07:00:00.000Z", { failingUsers: 8, failedSignIns: 8 }],
    ]);
    assert.deepEqual(perIp!.state === "findings" ? perIp!.setApart : [], [
      { field: "ipAddress", rows: 4 },
      { field: "userPrincipalName", rows: 5 },
    ]);
    for (const result of [perUser!, perIp!]) {
      assert.equal(result.coverage.rows, LARGE_ROWS);
      assert.equal(result.coverage.rowsRead, LARGE_ROWS);
      assert.equal(result.coverage.capped, false);
    }
  });
});

describe("bucket edges and time zones", () => {
  it("buckets in UTC, start inclusive and end exclusive, whatever offset a timestamp is written in", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(bucketEdgeSignIns()));
    const [finding, ...rest] = findings(result);
    assert.equal(rest.length, 0, "edge's 10 failures straddle 10:15 and are not one group");
    assert.deepEqual(finding?.key, { userPrincipalName: "zone@contoso.com" });
    assert.deepEqual(finding?.bucket, { from: "2026-12-01T10:15:00.000Z", to: "2026-12-01T10:30:00.000Z" });
    assert.equal(finding?.measure.value, 10);
    assert.ok(!finding?.evidence.ids.includes("zone-next"));
  });
});

describe("cap-truncated window", () => {
  it("covers only whole buckets after the oldest row read and keeps the asked window", () => {
    const rows = cappedSignIns();
    for (const check of [SIGNINS_FAILURES_PER_USER_15M, SIGNINS_FAILING_USERS_PER_IP_15M]) {
      const result = runCheck(check, input(rows, { window: CAPPED_ASKED_WINDOW, capped: true }));
      assert.equal(result.state, "none");
      // Oldest row read is 01:20; its bucket (01:15 to 01:30) is dropped.
      assert.deepEqual(result.coverage.window, { from: "2026-11-24T01:30:00.000Z", to: CAPPED_ASKED_WINDOW.to });
      assert.deepEqual(result.coverage.askedWindow, CAPPED_ASKED_WINDOW);
      assert.equal(result.coverage.rowsRead, CAP_ROWS);
      assert.equal(result.coverage.rows, CAP_ROWS - 10);
      assert.equal(result.coverage.capped, true);
      assert.equal(result.coverage.interactiveOnly, true);
      assert.equal(
        result.state === "none" ? result.message : "",
        "None in the covered window (2026-11-24T01:30:00.000Z to 2026-12-01T00:00:00.000Z). The read was capped at 10000 rows, so the asked window (2026-11-24T00:00:00.000Z to 2026-12-01T00:00:00.000Z) is covered only from 2026-11-24T01:30:00.000Z.",
      );
    }
  });

  it("never reports none for a bucket the cap may have split at a shared timestamp", () => {
    // 9 failures retained at the oldest timestamp; a 10th at the same instant was cut.
    const rows = [
      ...Array.from({ length: 9 }, (_, index) => signInRow(`tie-${index}`, "eve@contoso.com", "2026-12-01T10:05:00Z", 50126)),
      ...Array.from({ length: 5 }, (_, index) => signInRow(`new-${index}`, "fay@contoso.com", "2026-12-01T11:00:00Z", 0)),
    ] as unknown as AggregateRow[];
    const window = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-01T12:00:00.000Z" };
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(rows, { window, capped: true }));
    assert.equal(result.state, "none");
    assert.deepEqual(result.coverage.window, { from: "2026-12-01T10:15:00.000Z", to: window.to });
    assert.equal(result.coverage.rows, 5);
    assert.match(result.state === "none" ? result.message : "", /^None in the covered window \(2026-12-01T10:15:00\.000Z to /);
    assert.match(result.state === "none" ? result.message : "", /capped at 14 rows/);
  });

  it("is not evaluated when a capped read has no trustworthy lower bound", () => {
    const window = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" };
    const malformed = normalSignIns().map((row) => ({ ...row, createdDateTime: "2026-12-01 10:00" }));
    const oneBucket = [signInRow("only", "amy@contoso.com", "2026-12-01T10:05:00Z", 50126)] as unknown as AggregateRow[];
    const cases: [string, CheckRunInput][] = [
      ["empty", input([], { window, capped: true })],
      ["malformed times", input(malformed, { window, capped: true })],
      ["unreadable window start", input(normalSignIns(), { window: { from: "yesterday", to: window.to }, capped: true })],
      ["no complete bucket left", input(oneBucket, { window: undefined, capped: true })],
    ];
    for (const [label, runInput] of cases) {
      const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, runInput);
      assert.equal(result.state, "not-evaluated", label);
      if (result.state !== "not-evaluated") continue;
      assert.equal(result.reason, "capped", label);
      assert.match(result.recovery, /shorter window/, label);
    }
  });
});

describe("asked window", () => {
  // Window starts 10:05: one failure at 10:04 lies outside it, nine at 10:06 inside,
  // all in the same 10:00 to 10:15 UTC bucket.
  const rows = [
    signInRow("out-0", "hal@contoso.com", "2026-12-01T10:04:00Z", 50126),
    ...Array.from({ length: 9 }, (_, index) => signInRow(`in-${index}`, "hal@contoso.com", "2026-12-01T10:06:00Z", 50126)),
  ] as unknown as AggregateRow[];
  const window = { from: "2026-12-01T10:05:00.000Z", to: "2026-12-01T11:00:00.000Z" };

  for (const capped of [true, false]) {
    it(`never counts rows before the window start toward a bucket (${capped ? "capped" : "uncapped"})`, () => {
      const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(rows, { window, capped }));
      assert.equal(result.state, "none", JSON.stringify(result));
      assert.deepEqual(result.coverage.window, window);
      assert.equal(result.coverage.rows, 9);
      assert.equal(result.coverage.rowsRead, 10);
    });
  }

  it("is not evaluated when only a row outside the window has a required field", () => {
    const mixed = [
      signInRow("out-ip", "ivy@contoso.com", "2026-12-01T10:04:00Z", 50126, "203.0.113.70"),
      ...Array.from({ length: 3 }, (_, index) => signInRow(`in-noip-${index}`, "ivy@contoso.com", "2026-12-01T10:06:00Z", 50126, null)),
    ] as unknown as AggregateRow[];
    for (const capped of [true, false]) {
      const result = runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(mixed, { window, capped }));
      assert.equal(result.state, "not-evaluated", JSON.stringify(result));
      if (result.state !== "not-evaluated") continue;
      assert.equal(result.reason, "field-missing");
      assert.deepEqual(result.fields, ["ipAddress"]);
    }
  });

  it("drops rows after the window end too", () => {
    const late = [...rows.slice(1), signInRow("late", "hal@contoso.com", "2026-12-01T10:06:00Z", 50126)] as unknown as AggregateRow[];
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(late, { window: { from: window.from, to: "2026-12-01T10:05:30.000Z" } }));
    assert.equal(result.coverage.rows, 0);
    assert.equal(result.state, "none");
  });
});

describe("thresholds", () => {
  const failures = (count: number, errorCode: number | string = 50126) =>
    Array.from({ length: count }, (_, index) => ({
      id: `t-${index}`,
      userPrincipalName: "gus@contoso.com",
      ipAddress: "203.0.113.50",
      createdDateTime: `2026-12-01T10:${String(index).padStart(2, "0")}:00Z`,
      status: { errorCode },
    }));
  const users = (count: number) =>
    Array.from({ length: count }, (_, index) => signInRow(`u-${index}`, `u${index}@contoso.com`, "2026-12-01T10:01:00Z", 50126, "203.0.113.60")) as unknown as AggregateRow[];

  it("reports exactly 10 failures per user and not 9", () => {
    assert.equal(findings(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(failures(10))))[0]?.measure.value, 10);
    assert.equal(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(failures(9))).state, "none");
  });

  it("reports exactly 8 distinct failing users per IP and not 7", () => {
    assert.equal(findings(runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(users(8))))[0]?.measure.value, 8);
    assert.equal(runCheck(SIGNINS_FAILING_USERS_PER_IP_15M, input(users(7))).state, "none");
  });

  it("compares errorCode strictly: a string \"0\" counts as failed (projection keeps numbers)", () => {
    assert.equal(findings(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(failures(10, "0"))))[0]?.measure.value, 10);
    assert.equal(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(failures(10, 0))).state, "none");
  });
});

describe("gating", () => {
  it("is not evaluated with the part named when entra.signins is not granted", () => {
    const access = { grantedScopes: scopesWithout("entra.signins") };
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns(), {}, access));
    assert.equal(result.state, "not-evaluated");
    if (result.state !== "not-evaluated") return;
    assert.equal(result.reason, "service-part-not-granted");
    assert.equal(result.part, "entra.signins");
    assert.match(result.message, /entra\.signins/);
    assert.match(result.recovery, /Connections/);
    assert.equal(runCheck(DEVICES_NONCOMPLIANT_BY_OS_VERSION, input(deviceFixture(), {}, access)).state, "findings");
  });

  it("names the service when it is not connected at all", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns(), {}, { grantedScopes: [] }));
    assert.equal(result.state === "not-evaluated" ? result.message : "", "Entra is not connected for this organization (entra.signins), so this check was not evaluated.");
  });

  it("is not evaluated when the detected licence is below the sign-in tier", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns(), {}, { entraTier: "free" }));
    assert.equal(result.state, "not-evaluated");
    if (result.state !== "not-evaluated") return;
    assert.equal(result.reason, "licence-below-tier");
    assert.equal(result.requiredLicence, "Microsoft Entra ID P1 or P2");
    for (const tier of ["p1", "p2", "unknown"] as const) {
      assert.equal(runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns(), {}, { entraTier: tier })).state, "findings");
    }
    assert.equal(runCheck(DEVICES_NONCOMPLIANT_BY_OS_VERSION, input(deviceFixture(), {}, { entraTier: "free" })).state, "findings");
  });

  it("is not evaluated when the stored rows have expired", () => {
    const result = runCheck(SIGNINS_FAILURES_PER_USER_15M, input(normalSignIns(), { expired: true }));
    assert.equal(result.state === "not-evaluated" ? result.reason : "", "expired");
  });
});

describe("titles", () => {
  it("are factual: no attack wording in any finding title or check name", () => {
    const results = [
      ...runChecks(BUILT_IN_CHECKS, input([...normalSignIns(), ...sharedIpSignIns()])),
      runCheck(DEVICES_NONCOMPLIANT_BY_OS_VERSION, input(deviceFixture())),
    ];
    const titles = [
      ...BUILT_IN_CHECKS.map((check) => check.name),
      ...results.flatMap((result) => (result.state === "findings" ? result.findings.map((finding) => finding.title) : [])),
    ];
    assert.ok(titles.length > BUILT_IN_CHECKS.length);
    for (const title of titles) {
      assert.doesNotMatch(title, /spray|attack|suspicious/i);
      assert.match(title, /\(threshold: \d+\)$/);
    }
  });

  it("throw on an unknown check id", () => {
    assert.throws(() => runCheck("signins.unknown", input([])), /Unknown check/);
  });
});
