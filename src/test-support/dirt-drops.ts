/** What a broken scaffold block drops, for the route fakes of the build tests. */
import { Vec3 } from "vec3";
import type { Goal } from "../navigation/index.js";
import { itemOf, type FakeHarness } from "./fake-bot/index.js";
import { observation } from "./navigation.js";

/**
 * `spawn`: one dirt entity in the broken cell, as the server drops it (`scaffold-drops.ts`, Mine Labs 2026-11-12).
 * `walkTarget`: the entity a route's goal walks to, which the goal names when the route fake shows it nothing.
 * `collect`: the server's answer once the walk arrives (`fake-bot-entities.ts` `pickUp`): the collect, the entity gone,
 * the stack in the bag. It and `walkTarget` serve any lying item, one the fake server dropped itself too.
 */
export function dirtDrops(harness: FakeHarness) {
  const spawn = ({ x, y, z }: { x: number; y: number; z: number }): number =>
    harness.entities.spawn({ name: "item", position: new Vec3(x + 0.5, y + 0.3, z + 0.5), item: { name: "dirt", count: 1 } }).id;
  const walkTarget = (goal: Goal): number | null => {
    const resolved = goal.resolve(observation());
    const item = resolved.kind === "invalid" ? /Entity (\d+) is not currently observed/u.exec(resolved.observation) : null;
    return item === null ? null : Number(item[1]);
  };
  const collect = (id: number): void => {
    const { bot } = harness;
    const lying = bot.entities[id]!.getDroppedItem()!;
    bot.emit("playerCollect", bot.entity, bot.entities[id]!);
    harness.entities.remove(id);
    harness.inventory.updateSlot(harness.inventory.firstEmptySlotRange(9, 45)!, itemOf(bot.registry, lying.name, lying.count));
  };
  return { spawn, walkTarget, collect };
}
