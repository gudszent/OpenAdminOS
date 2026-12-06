import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { groupedAggregate, type AggregateRow, type GroupedAggregateSpec } from "./aggregate.js";

const count: GroupedAggregateSpec["measures"] = [{ name: "rows", kind: "count" }];

function signIn(id: string, user: string | null, createdDateTime: string, errorCode = 50126, ip = "203.0.113.7"): AggregateRow {
  return { id, userPrincipalName: user, ipAddress: ip, createdDateTime, status: { errorCode } };
}

describe("groupedAggregate", () => {
  it("groups by a key tuple and counts rows", () => {
    const rows = [
      { id: "1", operatingSystem: "Windows", osVersion: "10.0.19045" },
      { id: "2", operatingSystem: "Windows", osVersion: "10.0.19045" },
      { id: "3", operatingSystem: "Windows", osVersion: "10.0.22631" },
      { id: "4", operatingSystem: "macOS", osVersion: "10.0.19045" },
    ];
    const result = groupedAggregate(rows, {
      key: ["operatingSystem", "osVersion"],
      measures: count,
      threshold: { measure: "rows", min: 1 },
    });
    assert.deepEqual(
      result.groups.map((group) => [group.key, group.measures.rows, group.bucketStart]),
      [
        [["Windows", "10.0.19045"], 2, null],
        [["Windows", "10.0.22631"], 1, null],
        [["macOS", "10.0.19045"], 1, null],
      ],
    );
    assert.equal(result.rowCount, 4);
    assert.equal(result.groupedRows, 4);
  });

  it("applies eq, ne and in predicates on a nested field", () => {
    const rows = [
      signIn("a", "amy@contoso.com", "2026-12-01T10:00:00Z", 0),
      signIn("b", "amy@contoso.com", "2026-12-01T10:01:00Z", 50126),
      signIn("c", "amy@contoso.com", "2026-12-01T10:02:00Z", 50053),
    ];
    const run = (where: GroupedAggregateSpec["where"]) =>
      groupedAggregate(rows, {
        key: ["userPrincipalName"],
        ...(where ? { where } : {}),
        measures: count,
        threshold: { measure: "rows", min: 1 },
      }).groups[0]?.evidence.ids;
    assert.deepEqual(run({ field: "status.errorCode", op: "eq", value: 0 }), ["a"]);
    assert.deepEqual(run({ field: "status.errorCode", op: "ne", value: 0 }), ["b", "c"]);
    assert.deepEqual(run({ field: "status.errorCode", op: "in", values: [50053, 0] }), ["a", "c"]);
    assert.deepEqual(run(undefined), ["a", "b", "c"]);
  });

  it("puts 14:59:59.999 and 15:00:00.000 in different 15-minute UTC buckets", () => {
    const rows = [
      signIn("1", "amy@contoso.com", "2026-12-01T14:45:00.000Z"),
      signIn("2", "amy@contoso.com", "2026-12-01T14:59:59.999Z"),
      signIn("3", "amy@contoso.com", "2026-12-01T15:00:00.000Z"),
      // Same instant written with an offset lands in the UTC bucket.
      signIn("4", "amy@contoso.com", "2026-12-01T16:05:00+01:00"),
    ];
    const result = groupedAggregate(rows, {
      key: ["userPrincipalName"],
      bucket: { field: "createdDateTime", minutes: 15 },
      measures: count,
      threshold: { measure: "rows", min: 1 },
    });
    assert.deepEqual(
      result.groups.map((group) => [group.bucketStart, group.measures.rows, group.evidence.ids]),
      [
        ["2026-12-01T14:45:00.000Z", 2, ["1", "2"]],
        ["2026-12-01T15:00:00.000Z", 2, ["3", "4"]],
      ],
    );
  });

  it("counts distinct values once, with type kept apart", () => {
    const rows = [
      signIn("1", "amy@contoso.com", "2026-12-01T10:00:00Z"),
      signIn("2", "amy@contoso.com", "2026-12-01T10:01:00Z"),
      signIn("3", "ben@contoso.com", "2026-12-01T10:02:00Z"),
      { id: "4", ipAddress: "203.0.113.7", userPrincipalName: 1, createdDateTime: "2026-12-01T10:03:00Z" },
      { id: "5", ipAddress: "203.0.113.7", userPrincipalName: "1", createdDateTime: "2026-12-01T10:04:00Z" },
    ];
    const result = groupedAggregate(rows, {
      key: ["ipAddress"],
      measures: [
        { name: "users", kind: "distinct", field: "userPrincipalName" },
        { name: "rows", kind: "count" },
      ],
      threshold: { measure: "users", min: 1 },
    });
    assert.deepEqual(result.groups[0]?.measures, { users: 4, rows: 5 });
  });

  it("returns only groups that meet the threshold, inclusive", () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, index) => signIn(`a${index}`, "amy@contoso.com", "2026-12-01T10:00:00Z")),
      ...Array.from({ length: 9 }, (_, index) => signIn(`b${index}`, "ben@contoso.com", "2026-12-01T10:00:00Z")),
    ];
    const result = groupedAggregate(rows, {
      key: ["userPrincipalName"],
      measures: count,
      threshold: { measure: "rows", min: 10 },
    });
    assert.deepEqual(result.groups.map((group) => group.key), [["amy@contoso.com"]]);
    assert.equal(result.groupedRows, 19);
  });

  it("caps evidence ids and keeps the total", () => {
    const rows = Array.from({ length: 5 }, (_, index) =>
      index === 1
        ? { userPrincipalName: "amy@contoso.com", createdDateTime: "2026-12-01T10:00:00Z" }
        : signIn(`r${index}`, "amy@contoso.com", "2026-12-01T10:00:00Z"),
    );
    const spec = { key: ["userPrincipalName"], measures: count, threshold: { measure: "rows", min: 1 } };
    const capped = groupedAggregate(rows, { ...spec, evidenceLimit: 2 }).groups[0]?.evidence;
    assert.deepEqual(capped, { ids: ["r0", "r2"], total: 5 });
    const byOtherField = groupedAggregate(rows, { ...spec, idField: "createdDateTime", evidenceLimit: 1 }).groups[0]
      ?.evidence;
    assert.deepEqual(byOtherField, { ids: ["2026-12-01T10:00:00Z"], total: 5 });
    assert.equal(groupedAggregate(rows, { ...spec, evidenceLimit: 0 }).groups[0]?.evidence.ids.length, 0);
  });

  it("sets apart rows missing a key, bucket, measured or predicate field and never groups them", () => {
    const rows: AggregateRow[] = [
      signIn("ok", "amy@contoso.com", "2026-12-01T10:00:00Z"),
      signIn("no-user", null, "2026-12-01T10:00:00Z"),
      { id: "empty-user", userPrincipalName: "", ipAddress: "203.0.113.7", createdDateTime: "2026-12-01T10:00:00Z", status: { errorCode: 1 } },
      { id: "no-ip", userPrincipalName: "amy@contoso.com", createdDateTime: "2026-12-01T10:00:00Z", status: { errorCode: 1 } },
      signIn("bad-time", "amy@contoso.com", "not a date"),
      { id: "no-status", userPrincipalName: "amy@contoso.com", ipAddress: "203.0.113.7", createdDateTime: "2026-12-01T10:00:00Z" },
      { id: "object-key", userPrincipalName: { upn: "amy" }, createdDateTime: "2026-12-01T10:00:00Z", status: { errorCode: 1 } },
      // Rows the predicate excludes are not reported as missing other fields.
      { id: "success", createdDateTime: "2026-12-01T10:00:00Z", status: { errorCode: 0 } },
    ];
    const result = groupedAggregate(rows, {
      key: ["userPrincipalName"],
      where: { field: "status.errorCode", op: "ne", value: 0 },
      bucket: { field: "createdDateTime", minutes: 15 },
      measures: [{ name: "ips", kind: "distinct", field: "ipAddress" }],
      threshold: { measure: "ips", min: 1 },
    });
    assert.deepEqual(result.groups.map((group) => group.evidence.ids), [["ok"]]);
    assert.deepEqual(result.missing, [
      { field: "createdDateTime", rows: 1 },
      { field: "ipAddress", rows: 2 },
      { field: "status.errorCode", rows: 1 },
      { field: "userPrincipalName", rows: 3 },
    ]);
    assert.equal(result.rowsMissingFields, 6);
    assert.equal(result.groupedRows, 1);
    assert.equal(result.rowCount, 8);
  });

  it("orders by measure descending, then key, then bucket, whatever the input order", () => {
    const rows = [
      signIn("1", "ben@contoso.com", "2026-12-01T10:20:00Z"),
      signIn("2", "ben@contoso.com", "2026-12-01T10:00:00Z"),
      signIn("3", "amy@contoso.com", "2026-12-01T10:20:00Z"),
      signIn("4", "cat@contoso.com", "2026-12-01T10:00:00Z"),
      signIn("5", "cat@contoso.com", "2026-12-01T10:01:00Z"),
      signIn("6", "amy@contoso.com", "2026-12-01T10:00:00Z"),
    ];
    const spec: GroupedAggregateSpec = {
      key: ["userPrincipalName"],
      bucket: { field: "createdDateTime", minutes: 15 },
      measures: count,
      threshold: { measure: "rows", min: 1 },
    };
    const expected = [
      ["cat@contoso.com", "2026-12-01T10:00:00.000Z", 2],
      ["amy@contoso.com", "2026-12-01T10:00:00.000Z", 1],
      ["amy@contoso.com", "2026-12-01T10:15:00.000Z", 1],
      ["ben@contoso.com", "2026-12-01T10:00:00.000Z", 1],
      ["ben@contoso.com", "2026-12-01T10:15:00.000Z", 1],
    ];
    const shape = (input: AggregateRow[]) =>
      groupedAggregate(input, spec).groups.map((group) => [group.key[0], group.bucketStart, group.measures.rows]);
    assert.deepEqual(shape(rows), expected);
    assert.deepEqual(shape([...rows].reverse()), expected);
  });

  it("does not mutate its input", () => {
    const rows = [signIn("1", "amy@contoso.com", "2026-12-01T10:00:00Z")];
    const copy = structuredClone(rows);
    groupedAggregate(rows, { key: ["userPrincipalName"], measures: count, threshold: { measure: "rows", min: 1 } });
    assert.deepEqual(rows, copy);
  });

  it("reads only zoned ISO timestamps, and gets the same buckets in every time zone", () => {
    const script = `
      const { groupedAggregate } = await import(${JSON.stringify(new URL("./aggregate.ts", import.meta.url).href)});
      const rows = ["2026-12-01T10:00:00Z", "2026-12-01T10:14:59.999+00:00", "2026-12-01T19:20:00+09:00",
        "2026-12-01T10:00:00", "1", "Dec 1 2026", "2026-12-01"].map((time, index) => ({ id: String(index), time }));
      const result = groupedAggregate(rows, { key: [], bucket: { field: "time", minutes: 15 },
        measures: [{ name: "rows", kind: "count" }], threshold: { measure: "rows", min: 1 } });
      process.stdout.write(JSON.stringify(result));`;
    const outputs = ["UTC", "Asia/Tokyo", "America/Los_Angeles"].map((tz) => {
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    });
    assert.deepEqual(outputs[1], outputs[0]);
    assert.deepEqual(outputs[2], outputs[0]);
    assert.deepEqual(
      outputs[0].groups.map((group: { bucketStart: string; evidence: { ids: string[] } }) => [group.bucketStart, group.evidence.ids]),
      [
        ["2026-12-01T10:00:00.000Z", ["0", "1"]],
        ["2026-12-01T10:15:00.000Z", ["2"]],
      ],
    );
    assert.deepEqual(outputs[0].missing, [{ field: "time", rows: 4 }]);
  });

  it("sets apart timestamps outside the Date range instead of throwing, and sorts buckets by time", () => {
    const rows = [
      { id: "far", user: "amy", time: 1e20 },
      { id: "late", user: "amy", time: Date.UTC(2026, 11, 1, 10, 0) },
      // A year before 0 sorts before 2026 by time, not by its ISO text.
      { id: "early", user: "amy", time: Date.UTC(-1, 0, 1) },
    ];
    const result = groupedAggregate(rows, {
      key: ["user"],
      bucket: { field: "time", minutes: 15 },
      measures: count,
      threshold: { measure: "rows", min: 1 },
    });
    assert.deepEqual(
      result.groups.map((group) => group.evidence.ids),
      [["early"], ["late"]],
    );
    assert.deepEqual(result.missing, [{ field: "time", rows: 1 }]);
  });

  it("keeps a measure named __proto__ as a plain number", () => {
    const rows = [{ id: "1", user: "amy" }];
    const result = groupedAggregate(rows, {
      key: ["user"],
      measures: [{ name: "__proto__", kind: "count" }],
      threshold: { measure: "__proto__", min: 2 },
    });
    assert.deepEqual(result.groups, []);
    const shown = groupedAggregate(rows, {
      key: ["user"],
      measures: [{ name: "__proto__", kind: "count" }],
      threshold: { measure: "__proto__", min: 1 },
    }).groups[0]?.measures;
    assert.equal(Object.getOwnPropertyDescriptor(shown, "__proto__")?.value, 1);
  });

  it("chooses the same evidence ids over the cap whatever the input order", () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({ id: `r${String(index).padStart(2, "0")}`, user: "amy" }));
    const spec: GroupedAggregateSpec = {
      key: ["user"],
      measures: count,
      threshold: { measure: "rows", min: 1 },
      evidenceLimit: 5,
    };
    const expected = { ids: ["r00", "r01", "r02", "r03", "r04"], total: 30 };
    assert.deepEqual(groupedAggregate(rows, spec).groups[0]?.evidence, expected);
    assert.deepEqual(groupedAggregate([...rows].reverse(), spec).groups[0]?.evidence, expected);
    const shuffled = [...rows].sort((a, b) => ((Number(a.id.slice(1)) * 7) % 30) - ((Number(b.id.slice(1)) * 7) % 30));
    assert.deepEqual(groupedAggregate(shuffled, spec).groups[0]?.evidence, expected);
  });

  it("rejects an invalid spec", () => {
    const base = { key: ["id"], measures: count, threshold: { measure: "rows", min: 1 } };
    assert.throws(() => groupedAggregate([], { ...base, measures: [] }), RangeError);
    assert.throws(() => groupedAggregate([], { ...base, threshold: { measure: "users", min: 1 } }), RangeError);
    assert.throws(
      () => groupedAggregate([], { ...base, measures: [{ name: "rows", kind: "count" }, { name: "rows", kind: "count" }] }),
      RangeError,
    );
    assert.throws(() => groupedAggregate([], { ...base, bucket: { field: "t", minutes: 0 } }), RangeError);
    assert.throws(() => groupedAggregate([], { ...base, bucket: { field: "t", minutes: 7.5 } }), RangeError);
    assert.throws(() => groupedAggregate([], { ...base, evidenceLimit: -1 }), RangeError);
    assert.throws(() => groupedAggregate([], { ...base, threshold: { measure: "rows", min: Number.NaN } }), RangeError);
  });
});
