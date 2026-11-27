// Combat policy replies and transport failure classification.
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export interface CombatEditOutcome { readonly ok: boolean; readonly revision: string | null; readonly error: string | null }

const replySchema = z.object({ result: z.object({ status: z.string(), error: z.string().nullish(), policy: z.object({ revision: z.string() }).nullish() }), survivalPolicy: z.object({ revision: z.string() }).nullish() });

export function parseCombatEdit(data: unknown): CombatEditOutcome {
  const reply = replySchema.parse(data);
  return { ok: reply.result.status === "succeeded", revision: reply.result.policy?.revision ?? reply.survivalPolicy?.revision ?? null, error: reply.result.error ?? null };
}

const TRANSIENT_STANCE_ERROR = /COMBAT_POLICY_TRANSIENT|\[POLICY_(?:REVISION_STALE|SETTLING)\]|\[BODY_RESTARTED\]|\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]|session[ -]not[ -]found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET|ConnectionClosed|RequestTimeout|timed[ -]out/iu;

/** A failure the stance is sent again after: a named transport or settling failure. */
export function isTransientStanceError(error: string): boolean {
  return TRANSIENT_STANCE_ERROR.test(error);
}

/** Only a refusal of the stance's own values is final; an unknown failure is sent again before the next step. */
export function stanceErrorKind(error: string): "transient" | "refused" {
  if (isTransientStanceError(error)) return "transient";
  return /\[(?:MCP_CALL_FAILED|POLICY_UNKNOWN_PATH|POLICY_EMPTY_CHANGE)\]/u.test(error) ? "refused" : "transient";
}

/** Preserve opaque structured transport codes while keeping the human-readable error. */
export function combatCallError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const object = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const codes = [object?.code, object?.cause?.code];
  return codes.some((code) => code === 404 || code === ErrorCode.ConnectionClosed || code === ErrorCode.RequestTimeout || code === "ECONNREFUSED" || code === "ECONNRESET") ? `[COMBAT_POLICY_TRANSIENT] ${message}` : message;
}

/** A lost session needs a reconnect; a request timeout alone does not. */
export function isLostSession(error: Error): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) return true;
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  if (/\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]|session not found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET/iu.test(error.message)) return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET";
}
