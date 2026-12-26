// The walk to the bot's own near chests for what a hand-over is short of (private ticket #27).
import { chestKey, nextChestStop, takeFromChests, type NextStop } from "../gathering/chest-stock.ts";
import { withMaterialsKept } from "../gathering/gather-materials.ts";
import type { SkillContext } from "../skills.ts";
import { findPlayer, GO_TO_RANGE, navigateInput } from "../skills/positions.ts";
import { once } from "../skills/single-action.ts";
import { readOwnStock, TRADE_CHEST_REACH } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/**
 * Walks to the bot's own near chests for what a hand-over is short of and takes it, then back to where it stood when the
 * partner is no longer in sight from there. What it took is read from the bag by the caller.
 */
export async function fetchFromOwnChests(context: SkillContext, partner: string, short: readonly ItemCount[]): Promise<void> {
  if (context.self === undefined) return;
  const before = await context.runtime.status();
  const { near } = await readOwnStock(context.runtime, context.self, before);
  const nextStop: NextStop = async (needs, visited) => nextChestStop(needs, near.filter((row) => !visited.has(chestKey(row))), TRADE_CHEST_REACH);
  if ((await nextStop(short, new Set())) === undefined) return;
  await withMaterialsKept(context.runtime, short.map(({ item }) => item), async () => {
    const { stopped } = await takeFromChests(context, short, nextStop, async () => {});
    if (stopped || (findPlayer(await context.runtime.status(), partner)?.position ?? null) !== null) return;
    await once(context, "navigate", navigateInput(before.position, GO_TO_RANGE), "Come back from my chest to the one I trade with.", "back");
  });
}
