import type { OfficeTaskContext } from "@openadminos/agent-sdk";

/** What a teammate is asked to do with a handed-off finding. Fixed text: prompts follow it unfenced. */
export const OFFICE_HANDOFF_DIRECTIVE = "Investigate the finding named as the subject. Explain the change and recommend the next step using the supplied evidence.";
/** What a teammate is asked to do on a run of its own work order. */
export const OFFICE_REVIEW_DIRECTIVE = "Review the supplied evidence under the saved standing instructions.";

/**
 * A task context saved before the directive existed, as a retry clones it:
 * its question is the only statement of the task. The directive comes from
 * the two fixed texts here, never from the saved record, and a handed-off
 * question becomes the subject, which prompts fence.
 */
export function withOfficeDirective(context: OfficeTaskContext): OfficeTaskContext {
  if (context.directive === OFFICE_HANDOFF_DIRECTIVE || context.directive === OFFICE_REVIEW_DIRECTIVE) return context;
  const { directive: _unknown, ...saved } = context;
  return saved.question === OFFICE_REVIEW_DIRECTIVE
    ? { ...saved, directive: OFFICE_REVIEW_DIRECTIVE }
    : { ...saved, directive: OFFICE_HANDOFF_DIRECTIVE, subject: saved.subject ?? saved.question };
}
