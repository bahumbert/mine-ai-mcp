import assert from "node:assert/strict";
import { createRequire } from "node:module";
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { WorkstationOperations } from "../actions/temporary-workstation.js";
import { CarriedCounts } from "./carried-counts.js";
import { type FakeBotOptions, type FakeClock, type FakeWorld, createFakeBot } from "./fake-bot/index.js";
import { registryNameOf } from "./fake-bot/item-variants.js";

export const craftingRegistry = minecraftData("1.21.4");

type Recipe = ReturnType<Bot["recipesAll"]>[number];

function recipe(
  resultName: string,
  resultCount: number,
  ingredients: Readonly<Record<string, number>>,
  requiresTable = false,
): Recipe {
  const result = craftingRegistry.itemsByName[resultName];
  assert.ok(result, `unknown recipe result ${resultName}`);
  const inputs = Object.entries(ingredients).map(([name, count]) => {
    const item = craftingRegistry.itemsByName[name];
    assert.ok(item, `unknown recipe ingredient ${name}`);
    return { id: item.id, metadata: null, count: -count };
  });
  return {
    result: { id: result.id, metadata: null, count: resultCount },
    ingredients: inputs,
    delta: [...inputs, { id: result.id, metadata: null, count: resultCount }],
    requiresTable,
    inShape: [],
    outShape: [],
  };
}

const RECIPES = [
  recipe("oak_planks", 4, { oak_log: 1 }),
  recipe("stick", 4, { oak_planks: 2 }),
  recipe("oak_button", 1, { oak_planks: 1 }),
  recipe("crafting_table", 1, { oak_planks: 4 }),
  recipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true),
  recipe("stone_axe", 1, { cobblestone: 3, stick: 2 }, true),
];

export { recipe as craftingRecipe };

const requireWindows = createRequire(import.meta.url);

/** A real prismarine crafting-table window (type `minecraft:crafting`, the one Mineflayer's craft waits for). */
export const craftingTableWindow = (bot: Pick<Bot, "version">) =>
  requireWindows("prismarine-windows")(bot.version).createWindow(2, "minecraft:crafting", "Crafting", 10);

/**
 * Each native craft on a table opens its crafting-table window during the call, before the call resolves: Mineflayer's
 * craft awaits the table open before its clicks (`mineflayer/lib/plugins/craft.js:46`, `craft-lifetime.js:89-92`). A
 * craft with no table (the 2x2 grid) opens none.
 */
export function opensTableWindowDuringCraft(bot: Bot): void {
  const originalCraft = bot.craft.bind(bot);
  bot.craft = async (...argumentsValue) => {
    if (argumentsValue[2]) bot.emit("windowOpen", craftingTableWindow(bot));
    await originalCraft(...argumentsValue);
  };
}

/**
 * Aborts the attempt's signal right after the bot's nth crafted application (counted over the whole request, whatever
 * the native calls' counts); one signal per entry of `crafts`. A native call the nth application falls inside makes
 * the applications up to it, sends their receipts, then ends abandoned, as a call cut by the abort does.
 */
export function reflexAfterCrafts(bot: Bot, crafts: readonly number[]) {
  const controllers = crafts.map(() => new AbortController());
  const originalCraft = bot.craft.bind(bot);
  let made = 0;
  bot.craft = async (recipe, count, table, options) => {
    const wanted = count ?? 1;
    const cutAt = Math.min(...crafts.filter((reached) => reached > made && reached <= made + wanted), Number.POSITIVE_INFINITY);
    const cutSize = Math.min(cutAt - made, wanted);
    await originalCraft(recipe, cutSize, table, options);
    made += cutSize;
    if (cutAt === Number.POSITIVE_INFINITY) return;
    controllers[crafts.indexOf(cutAt)]!.abort(new Error("reflex took the body"));
    if (cutSize < wanted) {
      for (let receipt = 0; receipt < cutSize; receipt += 1) options?.onCrafted?.(recipe.result);
      throw new Error("Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks");
    }
  };
  return controllers.map((controller) => ({ signal: controller.signal }));
}

/** Where a temporary table stands in `tableOperations`. */
export const TEMPORARY_TABLE_POSITION = new Vec3(1, 64, 0);

/**
 * A temporary table that stands between attempts, with the operations a bot has for it (`calls` hears each one). The
 * table is a cell of the shared fake world (`world`): a placement sets it, a collect takes it back to air.
 */
export function tableOperations(bot: Bot, world: FakeWorld, counts: Map<number, number>, calls: string[]): WorkstationOperations {
  const position = TEMPORARY_TABLE_POSITION;
  const id = bot.registry.itemsByName.crafting_table!.id;
  return {
    place: async (_name, _signal, onPlacementSent) => {
      calls.push("place");
      onPlacementSent?.([position]); // the real placement calls it right before the packet
      world.setCell(position, "crafting_table");
      counts.set(id, (counts.get(id) ?? 0) - 1);
      return { kind: "placed", block: bot.blockAt(position)!, position };
    },
    moveToOpenGround: async () => false,
    collect: async () => {
      calls.push("collect");
      world.setCell(position, "air");
      counts.set(id, (counts.get(id) ?? 0) + 1);
      return { status: "succeeded" };
    },
  };
}

/** Where `craftingBot` stands its crafting table when one is available: next to the bot, within reach. */
const TABLE = new Vec3(1, 64, 0);

/**
 * A bot on the shared fake (`harness`) carrying `carried` in its inventory window, with the recipes above and a
 * `craft` that applies a recipe's delta to that window, as the server's slot updates would. `counts` is the window's
 * totals by item id (`CarriedCounts`: a test's `counts.set` rewrites the stacks). `tableAvailable` stands a crafting
 * table next to the bot, which the fake's `findBlocks` search finds. `recipes`: extra recipes offered before the fixture's own, as
 * Mineflayer lists other wood families first. `clock`: the harness's (a mocked one the test drives); the world age is
 * the server's own, which only the harness clock moves.
 * `groundY`: the fake world's ground, as `createFakeBot` takes it (`null`: open air, for a test that reads what blocks
 * are near the bot and must not count the stone under it).
 */
export function craftingBot(
  carried: Readonly<Record<string, number>>,
  tableAvailable = false,
  recipes: readonly Recipe[] = [],
  { clock, groundY, server, loadedColumns, cells }: {
    readonly clock?: FakeClock;
    readonly groundY?: FakeBotOptions["groundY"];
    readonly server?: FakeBotOptions["server"];
    readonly loadedColumns?: FakeBotOptions["loadedColumns"];
    /** Extra cells of the fake world (a wall beside a table, say); the table `tableAvailable` stands is one of them. */
    readonly cells?: FakeBotOptions["cells"];
  } = {},
) {
  const known = [...recipes, ...RECIPES];
  for (const name of Object.keys(carried)) assert.ok(craftingRegistry.itemsByName[registryNameOf(name)], `unknown test item ${name}`);
  const craftCalls: string[] = [];
  const harness = createFakeBot({
    clock,
    groundY,
    server,
    loadedColumns,
    version: craftingRegistry.version.minecraftVersion,
    carried,
    // `findBlocks` is the fake's own search over these cells (`fake-bot-find-blocks.ts`), as Mineflayer runs it.
    cells: { ...(tableAvailable ? { [`${TABLE.x},${TABLE.y},${TABLE.z}`]: "crafting_table" } : {}), ...cells },
    overrides: {
      closeWindow: async () => undefined,
      recipesAll: (itemType, _metadata, craftingTable) =>
        known.filter((candidate) => candidate.result.id === itemType && (!candidate.requiresTable || Boolean(craftingTable))),
      craft: async (selected, applications = 1) => {
        craftCalls.push(craftingRegistry.items[selected.result.id].name);
        for (const item of selected.delta) counts.set(item.id, (counts.get(item.id) ?? 0) + item.count * applications);
      },
    },
  });
  const counts = new CarriedCounts(harness.inventory, harness.bot.registry);
  return { bot: harness.bot, counts, craftCalls, harness };
}
