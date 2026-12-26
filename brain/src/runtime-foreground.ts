// The reply of a foreground action (`submit`, `wait_for_action`) reduced to the brain's `ForegroundState`; `runtime-client.ts` uses it.
import type { z } from "zod";
import { foregroundDataSchema } from "./runtime-schemas.ts";
import type { ForegroundState } from "./runtime-types.ts";

type SettledOutput = Extract<z.output<typeof foregroundDataSchema>, { state: "settled" }>["output"];

/** An ended action: its result, and its checkpoint when the runtime sent one. */
function settled(actionId: string, { result, request }: SettledOutput, storageError: string | null): ForegroundState {
  return { state: "settled", actionId, status: result.status, error: result.error ?? storageError, result, ...(request !== undefined && { checkpoint: request.evidence.checkpoint }) };
}

export function foregroundState(data: unknown): ForegroundState {
  const reply = foregroundDataSchema.parse(data);
  switch (reply.state) {
    case "accepted":
    case "pending":
      return { state: "pending", actionId: reply.actionId };
    case "settled":
      return settled(reply.actionId, reply.output, null);
    case "storage_failed":
      // The action ran; only its durable record failed. Report what the body did.
      return settled(reply.actionId, reply.output, reply.error);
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
