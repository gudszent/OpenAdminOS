/** The parts of an Electron IPC event this check reads. */
export interface IpcSenderLike<Contents> {
  sender: Contents & { mainFrame: FrameLike };
  senderFrame: FrameLike | null | undefined;
}

interface FrameLike {
  processId: number;
  routingId: number;
  parent: unknown;
}

/**
 * Refuses an IPC call unless it comes from the main window's top-level frame. Attaching to a running Chat answer
 * and stopping it name only a conversation, so an allowed URL in another window or a subframe is not enough.
 */
export function requireMainWindowTopFrame<Contents>(event: IpcSenderLike<Contents>, mainContents: Contents | undefined): void {
  const frame = event.senderFrame;
  const top = event.sender.mainFrame;
  if (
    !mainContents ||
    event.sender !== mainContents ||
    !frame ||
    frame.parent !== null ||
    frame.processId !== top.processId ||
    frame.routingId !== top.routingId
  ) {
    throw new Error("Only the main window's Chat page can follow or stop a running answer.");
  }
}
