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

/** A lost session needs a reconnect; a request timeout alone does not. */
export function isLostSession(error: Error): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) return true;
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  if (/\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]|session not found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET/iu.test(error.message)) return true;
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
