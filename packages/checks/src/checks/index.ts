import type { CheckDefinition } from "./definition.js";
import { DEVICES_NONCOMPLIANT_BY_OS_VERSION } from "./devices-noncompliant-by-os-version.js";
import { SIGNINS_FAILING_USERS_PER_IP_15M } from "./signins-failing-users-per-ip-15m.js";
import { SIGNINS_FAILURES_PER_USER_15M } from "./signins-failures-per-user-15m.js";

export type { CheckDefinition } from "./definition.js";
export { DEVICES_NONCOMPLIANT_BY_OS_VERSION, SIGNINS_FAILING_USERS_PER_IP_15M, SIGNINS_FAILURES_PER_USER_15M };

/** The built-in checks, in the order they are shown. */
export const BUILT_IN_CHECKS: readonly CheckDefinition[] = [
  SIGNINS_FAILURES_PER_USER_15M,
  SIGNINS_FAILING_USERS_PER_IP_15M,
  DEVICES_NONCOMPLIANT_BY_OS_VERSION,
];

const BY_ID = new Map(BUILT_IN_CHECKS.map((check) => [check.id, check]));

export function builtInCheck(id: string): CheckDefinition | undefined {
  return BY_ID.get(id);
}

/** Built-in checks that read the given resource. */
export function checksForResource(resource: string): CheckDefinition[] {
  return BUILT_IN_CHECKS.filter((check) => check.resource === resource);
}
