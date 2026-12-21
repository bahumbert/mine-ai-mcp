import type { SqlBotData } from "./sql-bot-data.js";
import { recordActionRequestOp, recordActionResponseOp } from "./operations/calls.js";

export type ActionCallStatus = "succeeded" | "partial" | "failed" | "cancelled" | "accepted" | "refused" | "pending" | "storage_failed" | "cancellation_requested";

export interface ActionRequestInput {
  readonly actionName: string;
  readonly rationale: string;
  readonly requestedAt: string;
  readonly request: unknown;
}

export interface ActionResponseInput {
  readonly requestId: number;
  readonly respondedAt: string;
  readonly durationMs: number;
  readonly status: ActionCallStatus;
  readonly response: unknown;
}

/** Make one accepted MCP action request visible before its action begins. */
export function recordActionRequest(data: SqlBotData, botId: string, request: ActionRequestInput): Promise<number> {
  const requestJson = serializeJson(request.request, "request");
  return data.run(recordActionRequestOp, {
    botId,
    actionName: request.actionName,
    rationale: request.rationale,
    requestedAt: request.requestedAt,
    requestJson,
  });
}

/** Complete one recorded request with the exact MCP response produced for its caller. */
export function recordActionResponse(data: SqlBotData, response: ActionResponseInput): Promise<void> {
  const responseJson = serializeJson(response.response, "response");
  return data.run(recordActionResponseOp, {
    requestId: response.requestId,
    respondedAt: response.respondedAt,
    durationMs: response.durationMs,
    status: response.status,
    responseJson,
  });
}

function serializeJson(value: unknown, field: "request" | "response"): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError(`Action call ${field} must be JSON-serializable.`);
  }
  return serialized;
}
