/** The activation half of `MineflayerBot.startEffect`: one use of a door or a gate, sent only for a run that still wants it. */
import { Vec3 } from "vec3";
import { raceSignal } from "../../utils/race-signal.js";
import type { PlannedOperation } from "../movements/movement.js";
import type { MineflayerBotSurface } from "./bot-surface.js";

type ActivationFailure = { readonly kind: "failed"; readonly observation: string };

/**
 * Look, check, then send with no wait between, as `use_gate` does: a use toggles, so a stop or a change of the block under the look sends none.
 * (Mineflayer's `activateBlock` sends after its look whatever happened meanwhile, `inventory.js`.) Null once the use is sent.
 */
export async function activateEffect(
  bot: Pick<MineflayerBotSurface, "blockAt" | "lookAt" | "sendBlockUse">,
  operation: Extract<PlannedOperation, { kind: "activate" }>,
  signal: AbortSignal,
  markIssued: () => void,
): Promise<ActivationFailure | null> {
  const cell = new Vec3(operation.position.x, operation.position.y, operation.position.z);
  const read = () => bot.blockAt(cell) as { readonly stateId?: number } | null;
  const seen = read();
  if (!seen) return { kind: "failed", observation: "Activation target was not loaded." };
  await raceSignal(bot.lookAt(cell.offset(0.5, 0.5, 0.5), false), signal);
  signal.throwIfAborted();
  const block = read();
  if (!block || block.stateId !== seen.stateId) return { kind: "failed", observation: "The activation target changed while the bot turned to it." };
  markIssued();
  bot.sendBlockUse(block);
  return null;
}
