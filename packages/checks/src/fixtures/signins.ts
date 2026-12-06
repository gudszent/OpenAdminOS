// Synthetic sign-in rows for the built-in checks. Documentation ranges only:
// contoso.com users and RFC 5737 addresses.
import type { AggregateRow } from "../aggregate.js";

export interface SignInFixtureRow {
  id: string;
  userPrincipalName?: string | null;
  ipAddress?: string | null;
  createdDateTime: string;
  status: { errorCode: number };
}

export function signInRow(
  id: string,
  userPrincipalName: string | null,
  createdDateTime: string,
  errorCode: number,
  ipAddress: string | null = "203.0.113.7",
): SignInFixtureRow {
  return { id, userPrincipalName, ipAddress, createdDateTime, status: { errorCode } };
}

function at(base: string, offsetSeconds: number): string {
  return new Date(Date.parse(base) + offsetSeconds * 1000).toISOString();
}

/** The window the normal fixture was read for. */
export const NORMAL_WINDOW = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" } as const;

/**
 * Normal window. Exact findings:
 * - failures per user: amy, 37 in the 10:00 bucket (one finding).
 *   ben has 9 (below 10); cara has 12 split 6 and 6 over two buckets.
 * - failing users per IP: none (every failure here is from one user per IP or
 *   fewer than 8 users).
 */
export function normalSignIns(): AggregateRow[] {
  const rows: SignInFixtureRow[] = [];
  for (let index = 0; index < 37; index += 1) {
    rows.push(signInRow(`amy-${String(index).padStart(2, "0")}`, "amy@contoso.com", at("2026-12-01T10:00:00Z", index * 20), index % 3 === 0 ? 50053 : 50126, "203.0.113.20"));
  }
  for (let index = 0; index < 9; index += 1) {
    rows.push(signInRow(`ben-${index}`, "ben@contoso.com", at("2026-12-01T11:00:00Z", index * 30), 50126, "203.0.113.21"));
  }
  for (let index = 0; index < 12; index += 1) {
    // 6 in 12:00-12:15 and 6 in 12:15-12:30.
    rows.push(signInRow(`cara-${String(index).padStart(2, "0")}`, "cara@contoso.com", at("2026-12-01T12:09:00Z", index * 60), 50126, "203.0.113.22"));
  }
  for (let index = 0; index < 50; index += 1) {
    rows.push(signInRow(`ok-${String(index).padStart(2, "0")}`, `user${index}@contoso.com`, at("2026-12-01T09:00:00Z", index * 10), 0, "203.0.113.30"));
  }
  return rows as unknown as AggregateRow[];
}

export const SHARED_IP = "198.51.100.10";

/**
 * Shared office IP: 9 users fail MFA interrupts (50074, 50076) from one IP in
 * the 08:00 bucket, as a whole office does after a policy change. Check 2
 * reports it; check 1 does not (at most 2 failures per user).
 */
export function sharedIpSignIns(): AggregateRow[] {
  const rows: SignInFixtureRow[] = [];
  for (let user = 0; user < 9; user += 1) {
    const upn = `staff${user}@contoso.com`;
    rows.push(signInRow(`ip-${user}-a`, upn, at("2026-12-01T08:00:00Z", user * 60), 50074, SHARED_IP));
    if (user < 4) rows.push(signInRow(`ip-${user}-b`, upn, at("2026-12-01T08:01:00Z", user * 60), 50076, SHARED_IP));
    rows.push(signInRow(`ip-${user}-ok`, upn, at("2026-12-01T08:02:00Z", user * 60), 0, SHARED_IP));
  }
  return rows as unknown as AggregateRow[];
}

/**
 * Missing keys: the normal fixture plus 12 failures without userPrincipalName
 * (enough to pass check 1 if they were grouped) and 3 without ipAddress. They
 * are set apart, never grouped as a "(no value)" finding.
 */
export function missingKeySignIns(): AggregateRow[] {
  const rows = normalSignIns() as unknown as SignInFixtureRow[];
  for (let index = 0; index < 12; index += 1) {
    rows.push(signInRow(`noupn-${index}`, null, at("2026-12-01T14:00:00Z", index * 10), 50126, "203.0.113.40"));
  }
  for (let index = 0; index < 3; index += 1) {
    rows.push(signInRow(`noip-${index}`, "dan@contoso.com", at("2026-12-01T15:00:00Z", index * 10), 50126, null));
  }
  return rows as unknown as AggregateRow[];
}

/** The 7-day window a capped read was asked for. */
export const CAPPED_ASKED_WINDOW = { from: "2026-11-24T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" } as const;
export const CAP_ROWS = 10_000;

/**
 * The 10,000 newest rows of a longer period: one failure per minute from
 * rotating users and IPs, newest first, so no group meets either threshold.
 * The oldest row read is 2026-11-24T01:20:00.000Z (10,000 minutes before the end).
 */
export function cappedSignIns(): AggregateRow[] {
  const end = Date.parse(CAPPED_ASKED_WINDOW.to);
  const rows: SignInFixtureRow[] = [];
  for (let index = 1; index <= CAP_ROWS; index += 1) {
    rows.push(
      signInRow(
        `cap-${String(index).padStart(5, "0")}`,
        `user${index % 50}@contoso.com`,
        new Date(end - index * 60_000).toISOString(),
        index % 2 === 0 ? 50126 : 0,
        `203.0.113.${index % 200}`,
      ),
    );
  }
  return rows as unknown as AggregateRow[];
}

/** A failed sign-in without one of its key fields at all (absent, not null), as Graph omits a property. */
function withoutField(row: SignInFixtureRow, field: "userPrincipalName" | "ipAddress"): SignInFixtureRow {
  const { [field]: _omitted, ...rest } = row;
  return rest as SignInFixtureRow;
}

/** Rows in the more-than-10,000 fixture. */
export const LARGE_ROWS = 12_000;
/** The newest background row of the large fixture; every row lies within 7 days before it. */
export const LARGE_END = "2026-12-01T23:00:00.000Z";

/**
 * More than 10,000 rows (12,000), uncapped. Background: one row every 30
 * seconds back from LARGE_END, every other one failed, from rotating users
 * (50) and IPs (200), so no group meets either threshold. Planted, exact:
 * - failures per user: lee, 12 in the 06:00 bucket (8 x 50126, 4 x 50053).
 * - failing users per IP: 8 users fail 50074 from 198.51.100.20 in the 07:00 bucket.
 * - 5 failures with no userPrincipalName field and 4 with no ipAddress field,
 *   set apart.
 */
export function largeSignIns(): AggregateRow[] {
  const planted: SignInFixtureRow[] = [];
  for (let index = 0; index < 12; index += 1) {
    planted.push(signInRow(`lee-${String(index).padStart(2, "0")}`, "lee@contoso.com", at("2026-12-01T06:00:00Z", index * 20), index % 3 === 0 ? 50053 : 50126, "203.0.113.250"));
  }
  for (let user = 0; user < 8; user += 1) {
    planted.push(signInRow(`office-${user}`, `office${user}@contoso.com`, at("2026-12-01T07:00:00Z", user * 60), 50074, "198.51.100.20"));
  }
  for (let index = 0; index < 5; index += 1) {
    planted.push(withoutField(signInRow(`anon-${index}`, null, at("2026-12-01T08:00:00Z", index * 10), 50126, "203.0.113.251"), "userPrincipalName"));
  }
  for (let index = 0; index < 4; index += 1) {
    planted.push(withoutField(signInRow(`mia-${index}`, "mia@contoso.com", at("2026-12-01T09:00:00Z", index * 10), 50126), "ipAddress"));
  }
  const end = Date.parse(LARGE_END);
  const rows: SignInFixtureRow[] = [];
  for (let index = 0; index < LARGE_ROWS - planted.length; index += 1) {
    rows.push(
      signInRow(
        `bg-${String(index).padStart(5, "0")}`,
        `bg${index % 50}@contoso.com`,
        new Date(end - index * 30_000).toISOString(),
        index % 2 === 0 ? 50126 : 0,
        `203.0.113.${index % 200}`,
      ),
    );
  }
  return [...rows, ...planted] as unknown as AggregateRow[];
}

/**
 * Bucket edges and time zones. Buckets are UTC 15-minute intervals, start
 * inclusive and end exclusive, whatever offset a timestamp is written in.
 * - edge: 5 failures at 10:14:59.999Z (written +01:00) and 5 at 10:15:00.000Z,
 *   10 in all but in two buckets, so no finding.
 * - zone: 10 failures from 10:15:00Z to 10:29:59.999Z written +05:45 (16:00
 *   to 16:14 in Kathmandu), and one at 10:30:00Z that belongs to the next
 *   bucket. One finding: 10 in 10:15 to 10:30 UTC.
 */
export function bucketEdgeSignIns(): AggregateRow[] {
  const rows: SignInFixtureRow[] = [];
  for (let index = 0; index < 5; index += 1) {
    rows.push(signInRow(`edge-a${index}`, "edge@contoso.com", "2026-12-01T11:14:59.999+01:00", 50126, "203.0.113.80"));
    rows.push(signInRow(`edge-b${index}`, "edge@contoso.com", "2026-12-01T10:15:00.000Z", 50126, "203.0.113.80"));
  }
  for (let index = 0; index < 9; index += 1) {
    rows.push(signInRow(`zone-${index}`, "zone@contoso.com", `2026-12-01T16:${String(index).padStart(2, "0")}:00+05:45`, 50126, "203.0.113.81"));
  }
  rows.push(signInRow("zone-9", "zone@contoso.com", "2026-12-01T16:14:59.999+05:45", 50126, "203.0.113.81"));
  rows.push(signInRow("zone-next", "zone@contoso.com", "2026-12-01T16:15:00+05:45", 50126, "203.0.113.81"));
  return rows as unknown as AggregateRow[];
}
