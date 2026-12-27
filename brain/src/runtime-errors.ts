// Runtime transport errors, lost-session detection and the runtime's outcome code.
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ModelUnavailable } from "./chat-model.ts";
import { BodyStopped } from "./runtime-stopped.ts";

/** Identify structured transport errors that permit retrying a combat policy call. */
export function isTransientTransportError(error: unknown): boolean {
  const object = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const codes = [object?.code, object?.cause?.code];
  return codes.some((code) => code === 404 || code === ErrorCode.ConnectionClosed || code === ErrorCode.RequestTimeout || code === "ECONNREFUSED" || code === "ECONNRESET");
}

/** The runtime's codes for a lost session: it stopped answering, exited, or lost its Minecraft connection (the host restarts it). */
export const LOST_RUNTIME_CODE = /\[RUNTIME_(?:UNRESPONSIVE|EXITED|DISCONNECTED)\]/u;

/**
 * A lost session needs a reconnect; a request timeout alone does not. A 404 is a gone session; a 503 is the host's answer
 * while the runtime starts or saves its failure, so the session is away until it reads again.
 */
export function isLostSession(error: Error): boolean {
  if (error instanceof StreamableHTTPError && (error.code === 404 || error.code === 503)) return true;
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  if (LOST_RUNTIME_CODE.test(error.message) || /session not found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET/iu.test(error.message)) return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET";
}

/**
 * Whether the body is away (stopped, its session lost, or restarted by the host), so a line waits for it as for a model
 * server. Never a model error: a model outage's text can hold `fetch failed` or a 404, and a bad reply (`[LLM_BAD_REPLY]`)
 * quotes the model's words, which can hold a 404 too; a code starting `LLM_` is never the body.
 */
export function bodyAway(error: unknown): boolean {
  if (error instanceof ModelUnavailable) return false;
  if (error instanceof BodyStopped) return true;
  if (!(error instanceof Error)) return false;
  if (errorCode(error.message)?.startsWith("LLM_") === true) return false;
  return isLostSession(error) || error.message.includes("[BODY_RESTARTED]");
}

/** The runtime's outcome code: the bracketed prefix its errors start with, e.g. `HOSTILE_CONTACT`. */
export function errorCode(error: string | null | undefined): string | null {
  return /^\[([A-Z_]+)\]/u.exec(error ?? "")?.[1] ?? null;
}

/** A host's 503 while it starts or saves its failure: the call was not done, and the body is away until it reads again. */
export function isStartingRefusal(error: Error): boolean {
  return error instanceof StreamableHTTPError && error.code === 503;
}

/** The error of a call the body restarted under, or the starting host refused: the step is not failed by it. */
export function restartedError(name: string): Error {
  return new Error(`[BODY_RESTARTED] the body restarted: ${name} was not done`);
}
