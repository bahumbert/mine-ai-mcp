// The fake table-craft window: a test that counts windows relies on this order and on the 2x2 craft opening none.
import assert from "node:assert/strict";
import test from "node:test";
import { craftingBot, opensTableWindowDuringCraft } from "./crafting.js";
import { listenersAddedSince } from "./fake-bot/index.js";

test("a table craft's window opens before the craft's result is carried, and a craft with no table opens none", async () => {
  // Mineflayer's craft awaits the table open before its clicks (craft.js:46, craft-lifetime.js:89-92).
  const { bot, counts } = craftingBot({ cobblestone: 3, stick: 2, oak_log: 1 }, true);
  opensTableWindowDuringCraft(bot);
  const added = listenersAddedSince(bot);
  const pickaxe = bot.registry.itemsByName.stone_pickaxe!.id;
  const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table!.id, maxDistance: 4 })!;
  const carriedWhenWindowOpened: number[] = [];
  const onWindow = () => {
    carriedWhenWindowOpened.push(counts.get(pickaxe) ?? 0);
  };
  bot.on("windowOpen", onWindow);

  await bot.craft(bot.recipesAll(pickaxe, null, table)[0]!, 1, table);
  assert.deepEqual(carriedWhenWindowOpened, [0], "no pickaxe was carried yet when the window opened");
  assert.equal(counts.get(pickaxe), 1);

  await bot.craft(bot.recipesAll(bot.registry.itemsByName.oak_planks!.id, null, null)[0]!, 1);
  bot.off("windowOpen", onWindow);
  assert.equal(carriedWhenWindowOpened.length, 1, "the 2x2 craft opened no window");
  assert.equal(added("windowOpen"), 0);
});
