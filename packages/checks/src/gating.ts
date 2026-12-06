// Whether a check may run for an organization. Derived from the service
// registry and the existing Graph licence rule, never from per-check scope
// lists. See docs/SPEC.md, "Checks", Gating.
import {
  SERVICE_PARTS,
  classifyGraphAccessDenied,
  grantedParts,
  partLabel,
  serviceById,
  serviceStatus,
  type DetectedEntraTier,
  type ServicePart,
} from "@openadminos/agent-sdk";
import type { CheckDefinition } from "./checks/definition.js";

export interface CheckAccess {
  /**
   * Scopes granted to the organization, in any accepted form. Undefined means
   * a tenant connected before grants were recorded, which the service
   * registry treats as holding every default part.
   */
  readonly grantedScopes?: readonly string[] | undefined;
  /** Detected Entra tier. Unknown or absent never blocks a check. */
  readonly entraTier?: DetectedEntraTier | undefined;
}

export type CheckGate =
  | { readonly allowed: true; readonly part: ServicePart }
  | {
      readonly allowed: false;
      readonly reason: "service-part-not-granted" | "licence-below-tier";
      readonly part: ServicePart;
      readonly message: string;
      readonly recovery: string;
      readonly requiredLicence?: string;
    };

/** The requestable service part whose cache the resource belongs to. */
export function partForResource(resource: string): ServicePart | undefined {
  return SERVICE_PARTS.find((part) => (part.cacheResources as readonly string[]).includes(resource));
}

export function gateCheck(check: CheckDefinition, access: CheckAccess): CheckGate {
  const part = partForResource(check.resource);
  // Every built-in resource is fed by a part; a missing one is a definition bug.
  if (!part) throw new Error(`Check ${check.id} reads ${check.resource}, which no service part provides.`);
  const grants = access.grantedScopes === undefined ? {} : { grantedScopes: access.grantedScopes };
  if (!grantedParts(grants).some((granted) => granted.id === part.id)) {
    const service = serviceById(part.service).title;
    if (serviceStatus(grants, part.service) === "missing") {
      return {
        allowed: false,
        reason: "service-part-not-granted",
        part,
        message: `${service} is not connected for this organization (${part.id}), so this check was not evaluated.`,
        recovery: `Add ${service} in Connections, then run the checks again.`,
      };
    }
    return {
      allowed: false,
      reason: "service-part-not-granted",
      part,
      message: `This check needs ${partLabel(part)} (${part.id}), which is not granted for this organization, so it was not evaluated.`,
      recovery: `Add ${partLabel(part)} in Connections, then run the checks again.`,
    };
  }
  // Reuses the licence rule Graph denials are classified with, so the tier a
  // resource needs is defined in one place.
  const licence = classifyGraphAccessDenied({ path: check.graphPath, entraTier: access.entraTier });
  if (licence.cause === "missing-licence") {
    const required = licence.requiredLicence ?? "a higher licence";
    return {
      allowed: false,
      reason: "licence-below-tier",
      part,
      message: `Reading ${partLabel(part)} needs ${required}, and the detected tenant licence is ${tierLabel(access.entraTier)}, so this check was not evaluated.`,
      recovery: licence.recovery,
      requiredLicence: required,
    };
  }
  return { allowed: true, part };
}

function tierLabel(tier: DetectedEntraTier | undefined): string {
  switch (tier) {
    case "free":
      return "Microsoft Entra ID Free";
    case "p1":
      return "Microsoft Entra ID P1";
    case "p2":
      return "Microsoft Entra ID P2";
    default:
      return "unknown";
  }
}
