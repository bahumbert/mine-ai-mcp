/**
 * The walk back to an own pocket bed digs the roof over the shaft: `sleep` closes it before the night
 * (spec 2026-12-07-l4b-shelter-bed D9, the owner's night-shelter exception to Rule #0). One block, over the bot's own head
 * only: it builds no wall and touches no bed that is not this bot's, nor one in a protected region.
 */
import type { Bot } from "mineflayer";
import { fallbackScaffoldItem, preferredScaffoldItem } from "../../navigation/mineflayer/movement-policy.js";
import type { WorldBlock } from "../../world/index.js";
import { placeSolidBlockInto } from "../../world/placement.js";
import { openPocketCells } from "./bed-site.js";
import { unshelteredTakeBackOf } from "./bed-take-back.js";

/**
 * Put a carried building block over the bot's head when that is the one opening of its own pocket bed. Nothing is sent
 * otherwise. A block it could not place is no error, the night is slept all the same; a cancel throws.
 */
export async function closePocketRoof(bot: Bot, bed: WorldBlock, signal?: AbortSignal): Promise<void> {
  const state = unshelteredTakeBackOf(bot, bed);
  if (!state) return;
  const { foot, head } = state.bed;
  const open = openPocketCells(bot, foot, head);
  const roof = bot.entity.position.floored().offset(0, 2, 0);
  if (open?.length !== 1 || !open[0]!.equals(roof)) return;
  await placeSolidBlockInto(bot, roof, preferredScaffoldItem(bot) ?? fallbackScaffoldItem(bot), { signal });
}
