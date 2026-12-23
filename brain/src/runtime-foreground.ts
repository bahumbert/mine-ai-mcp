// The reply of a foreground action (`submit`, `wait_for_action`) reduced to the brain's `ForegroundState`; `runtime-client.ts` uses it.
import { foregroundDataSchema } from "./runtime-schemas.ts";
import type { ForegroundState } from "./runtime-types.ts";

export function foregroundState(data: unknown): ForegroundState {
  const reply = foregroundDataSchema.parse(data);
  switch (reply.state) {
    case "accepted":
    case "pending":
      return { state: "pending", actionId: reply.actionId };
    case "settled":
      return { state: "settled", actionId: reply.actionId, status: reply.output.result.status, error: reply.output.result.error ?? null, result: reply.output.result };
    case "storage_failed":
      // The action ran; only its durable record failed. Report what the body did.
      return { state: "settled", actionId: reply.actionId, status: reply.output.result.status, error: reply.output.result.error ?? reply.error, result: reply.output.result };
    case "refused":
      return {
        state: "refused",
        code: reply.code,
        error: reply.error,
        activeActionId: reply.activeActionId ?? null,
        unretrievedActionId: reply.unretrievedActionId ?? null,
      };
  }
}
