/** The farmland block states of the running server: tilled soil, which a fall tramples and no route should land on. */
import type { Bot } from "mineflayer";

/** Whether a block read from the world is tilled soil, by the same trait: its state holds moisture. Nothing loaded is not. */
export function isTilledSoil(block: Pick<NonNullable<ReturnType<Bot["blockAt"]>>, "getProperties"> | null): boolean {
  return block !== null && "moisture" in block.getProperties();
}

/** The registry blocks that can be tilled soil: the ones whose states hold moisture. */
export function tilledSoilNames(bot: Pick<Bot, "registry">): string[] {
  return bot.registry.blocksArray.filter((entry) => entry.states?.some((state) => state.name === "moisture")).map((entry) => entry.name);
}

/** Every state id of every tilled-soil block: a landing on one tramples the crop. */
export function farmlandStateIds(bot: Pick<Bot, "registry">): Set<number> {
  const ids = new Set<number>();
  for (const name of tilledSoilNames(bot)) {
    const block = bot.registry.blocksByName[name];
    if (!block) continue;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) ids.add(stateId);
  }
  return ids;
}
