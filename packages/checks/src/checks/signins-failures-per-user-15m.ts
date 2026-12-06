import { measureOf, type CheckDefinition } from "./definition.js";

export const SIGNINS_FAILURES_PER_USER_15M: CheckDefinition = {
  id: "signins.failures-per-user-15m",
  version: 1,
  name: "Failed sign-ins per user in 15 minutes (threshold: 10)",
  resource: "signIns",
  graphPath: "/auditLogs/signIns",
  requiredFields: ["status.errorCode", "userPrincipalName", "createdDateTime"],
  timeField: "createdDateTime",
  interactiveOnlyApplies: true,
  evidenceSplitField: "status.errorCode",
  aggregate: {
    key: ["userPrincipalName"],
    // Failed means any non-zero error code, the predicate Chat already uses.
    where: { field: "status.errorCode", op: "ne", value: 0 },
    bucket: { field: "createdDateTime", minutes: 15 },
    measures: [{ name: "failedSignIns", kind: "count" }],
    threshold: { measure: "failedSignIns", min: 10 },
  },
  title: (group) =>
    `${measureOf(group, "failedSignIns")} failed sign-ins for one user in 15 minutes (threshold: 10)`,
};
