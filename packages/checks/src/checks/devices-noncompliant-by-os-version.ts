import { measureOf, plural, type CheckDefinition } from "./definition.js";

export const DEVICES_NONCOMPLIANT_BY_OS_VERSION: CheckDefinition = {
  id: "devices.noncompliant-by-os-version",
  version: 1,
  name: "Non-compliant devices per OS and version (threshold: 1)",
  resource: "managedDevices",
  graphPath: "/deviceManagement/managedDevices",
  requiredFields: ["complianceState", "operatingSystem", "osVersion"],
  interactiveOnlyApplies: false,
  aggregate: {
    key: ["operatingSystem", "osVersion"],
    where: { field: "complianceState", op: "eq", value: "noncompliant" },
    measures: [{ name: "noncompliantDevices", kind: "count" }],
    threshold: { measure: "noncompliantDevices", min: 1 },
  },
  title: (group) =>
    `${plural(measureOf(group, "noncompliantDevices"), "non-compliant device", "non-compliant devices")} on ${group.key
      .map(String)
      .join(" ")} (threshold: 1)`,
};
