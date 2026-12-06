import { measureOf, type CheckDefinition } from "./definition.js";

/**
 * A shared office IP or VPN egress produces findings here that are not
 * attacks, so the title stays factual and the error-code split in the
 * evidence carries the explanation.
 */
export const SIGNINS_FAILING_USERS_PER_IP_15M: CheckDefinition = {
  id: "signins.failing-users-per-ip-15m",
  version: 1,
  name: "Failed sign-ins for distinct users from one IP in 15 minutes (threshold: 8)",
  resource: "signIns",
  graphPath: "/auditLogs/signIns",
  requiredFields: ["status.errorCode", "ipAddress", "userPrincipalName", "createdDateTime"],
  timeField: "createdDateTime",
  interactiveOnlyApplies: true,
  evidenceSplitField: "status.errorCode",
  aggregate: {
    key: ["ipAddress"],
    where: { field: "status.errorCode", op: "ne", value: 0 },
    bucket: { field: "createdDateTime", minutes: 15 },
    measures: [
      { name: "failingUsers", kind: "distinct", field: "userPrincipalName" },
      { name: "failedSignIns", kind: "count" },
    ],
    threshold: { measure: "failingUsers", min: 8 },
  },
  title: (group) =>
    `Failed sign-ins for ${measureOf(group, "failingUsers")} users from one IP in 15 minutes (threshold: 8)`,
};
