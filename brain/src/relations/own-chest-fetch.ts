// The walk to the bot's own near chests for what a hand-over is short of (private ticket #27).
import { chestKey, justTake, nextChestStop, takeFromChests, type NextStop } from "../gathering/chest-stock.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { openHomeDoorway } from "../shelter/doorway.ts";
import type { SkillContext } from "../skills.ts";
import { findPlayer, GO_TO_RANGE, navigateInput } from "../skills/positions.ts";
import { once } from "../skills/single-action.ts";
import { readOwnStock, TRADE_CHEST_REACH } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/**
 * Walks to the bot's own near chests for what a hand-over is short of and takes it, then back to where it stood when the
 * partner is no longer in sight from there, unless the give walks on to the spot the partner told (`walksOn`). What it took
 * is read from the bag by the caller. A spent hold (`stalledRequest`) at a chest ends the stops and sends no walk back (the
 * same order to the same hold, plan 2026-12-28-fix-repeated-holds Task 2b); its text is returned, else undefined.
 */
export async function fetchFromOwnChests(context: SkillContext, partner: string, short: readonly ItemCount[], walksOn: boolean): Promise<string | undefined> {
  if (context.self === undefined) return undefined;
  const before = await context.runtime.status();
  // A failed read plans no walk: `get_items` covers what is short.
  const near = (await readOwnStock(context.runtime, context.self, before))?.near ?? [];
  const nextStop: NextStop = async (needs, visited) => nextChestStop(needs, near.filter((row) => !visited.has(chestKey(row))), TRADE_CHEST_REACH);
  if ((await nextStop(short, new Set())) === undefined) return undefined;
  // The walk is no skill step: my small home's closed doorway opens here, as `runStep` would open it.
  if (await openHomeDoorway(context, { skill: "get_items", items: [...short] }) === "stopped") return undefined;
  let held: string | undefined;
  await withMaterialsKept(context.runtime, short.map(({ item }) => item), async () => {
    const taking = await takeFromChests(context, short, nextStop, justTake);
    held = taking.held;
    if (taking.stopped || taking.held !== undefined || walksOn || (findPlayer(await context.runtime.status(), partner)?.position ?? null) !== null) return;
    await once(context, "navigate", navigateInput(before.position, GO_TO_RANGE), "Come back from my chest to the one I trade with.", "back");
  });
  return held;
}
