// The body stopped for good: the runtime's final answer (`[RUNTIME_STOPPED]`) and the error that carries it.

/** The runtime's final answer: the body is out of the world for good (`[RUNTIME_STOPPED]`); its message is the runtime's text. */
export class BodyStopped extends Error {}

export const STOPPED_MARK = "[RUNTIME_STOPPED]";

/** The `BodyStopped` of an error whose message carries the runtime's final answer, else null. The `MCP error <code>: ` prefix is cut: it is not the runtime's text. */
export function stoppedBody(error: unknown): BodyStopped | null {
  if (!(error instanceof Error) || !error.message.includes(STOPPED_MARK)) return null;
  return new BodyStopped(error.message.slice(error.message.indexOf(STOPPED_MARK)));
}
