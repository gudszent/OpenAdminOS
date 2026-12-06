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
