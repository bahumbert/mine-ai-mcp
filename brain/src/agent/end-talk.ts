// Ends an agent's conversation the way a takeover does: at once, with no model call for its gist.

import type { ConversationController } from "../conversation/controller.ts";

/** Ends the talk at once (no gist model call: the fallback gist is kept) and resolves once its memory is saved. */
export async function endTalkNow(talks: ConversationController | null): Promise<void> {
  talks?.end("taken_over", AbortSignal.abort());
  await talks?.finished();
}
