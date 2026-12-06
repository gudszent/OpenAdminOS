// Synthetic managed devices for the device check.
import type { AggregateRow } from "../aggregate.js";

function device(id: string, operatingSystem: string | null, osVersion: string | null, complianceState: string): AggregateRow {
  return { id, deviceName: `PC-${id}`, operatingSystem, osVersion, complianceState };
}

/**
 * Several OS and version groups. Exact non-compliant groups, ranked:
 * Windows 10.0.19045 (14); iOS 17.5.1 (3) and macOS 14.6 (3), tied and ranked
 * by key; Windows 10.0.22631 (1). Compliant and unknown devices are not counted.
 * Two non-compliant devices lack osVersion and are set apart.
 */
export function deviceFixture(): AggregateRow[] {
  const rows: AggregateRow[] = [];
  for (let index = 0; index < 14; index += 1) rows.push(device(`w19-${String(index).padStart(2, "0")}`, "Windows", "10.0.19045", "noncompliant"));
  for (let index = 0; index < 20; index += 1) rows.push(device(`w19c-${index}`, "Windows", "10.0.19045", "compliant"));
  for (let index = 0; index < 3; index += 1) rows.push(device(`mac-${index}`, "macOS", "14.6", "noncompliant"));
  for (let index = 0; index < 3; index += 1) rows.push(device(`ios-${index}`, "iOS", "17.5.1", "noncompliant"));
  rows.push(device("w22-0", "Windows", "10.0.22631", "noncompliant"));
  rows.push(device("w22-1", "Windows", "10.0.22631", "unknown"));
  rows.push(device("nover-0", "Windows", null, "noncompliant"));
  rows.push(device("nover-1", "Android", null, "noncompliant"));
  return rows;
}
