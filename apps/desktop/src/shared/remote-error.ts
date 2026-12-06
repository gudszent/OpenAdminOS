/** Electron wraps host errors as "Error invoking remote method '<channel>': <Name>: <message>". */
export const REMOTE_ERROR_PREFIX = /^Error invoking remote method ['"][^'"]+['"]: (?:(\w*Error): )?/;

/** The host's error without Electron's wrapper, under the host's error name. */
export function toHostError(error: unknown): Error {
  if (error instanceof Error) {
    const prefix = REMOTE_ERROR_PREFIX.exec(error.message);
    if (!prefix) return error;
    const hostError = new Error(error.message.slice(prefix[0].length));
    hostError.name = prefix[1] ?? error.name;
    return hostError;
  }

  return new Error(typeof error === "string" ? error : "Unknown OpenAdminOS error.");
}
