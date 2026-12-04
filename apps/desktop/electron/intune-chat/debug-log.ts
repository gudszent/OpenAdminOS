import { appendFileSync } from "node:fs";

/**
 * Opt-in debug trace of the Chat tool loop. When OPENADMINOS_CHAT_DEBUG_LOG
 * names a file, every model call appends one JSON line with the full system
 * prompt, prompt, reply schema and raw reply. The file holds tenant data and
 * stays on this device; nothing is written when the variable is unset.
 */
export function chatDebugLogPath(): string | undefined {
  const path = process.env.OPENADMINOS_CHAT_DEBUG_LOG?.trim();
  return path ? path : undefined;
}

export function writeChatDebugEntry(entry: Record<string, unknown>, path = chatDebugLogPath()): void {
  if (!path) return;
  try {
    // Owner-only: the file holds tenant data and prompts.
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.warn("[intune-chat][debug] could not write the debug log", path, error instanceof Error ? error.message : String(error));
  }
}
