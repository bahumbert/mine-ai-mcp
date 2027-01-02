// The hostile mobs that a view_status reply names for a bot's way out (the hole-stays-shut check reads them).
import { z } from "zod";
import { stoppedBody } from "./runtime-stopped.ts";
import type { Position } from "./runtime-types.ts";

/** A hostile mob that would reach a bot at an exit: its name and its distance from it, in blocks. */
export interface ExitThreat {
  readonly name: string;
  readonly distance: number;
}

/** `view_status`'s reply: the threats sit in `result.situation.nearby`; a failed read has no situation. */
const exitThreatsReply = z.object({ result: z.object({ situation: z.object({ nearby: z.object({ exitThreats: z.array(z.object({ name: z.string(), distance: z.number() })).optional() }).optional() }).optional() }).optional() });

/** The threats a `view_status` reply names for an exit; `[]` when none is named or the reply does not parse. */
export function exitThreatsOfReply(reply: unknown): readonly ExitThreat[] {
  const parsed = exitThreatsReply.safeParse(reply);
  return parsed.success ? (parsed.data.result?.situation?.nearby?.exitThreats ?? []) : [];
}

/**
 * The threats for `exit`: `call` is the runtime's `view_status` with the `exit` argument it is given; `[]` when the read fails.
 * A body stop is not a failed read: it goes on to the flow, which stops.
 */
export async function readExitThreats(call: (args: Record<string, unknown>) => Promise<unknown>, exit: Position): Promise<readonly ExitThreat[]> {
  try {
    return exitThreatsOfReply(await call({ exit: { x: exit.x, y: exit.y, z: exit.z } }));
  } catch (error) {
    if (stoppedBody(error) !== null) throw error;
    return [];
  }
}
