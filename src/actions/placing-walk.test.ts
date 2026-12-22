// Each action that puts a station or a chest down at home takes the few steps to a spot that sees where it goes.
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../navigation/index.js";
import { craftingBot } from "../test-support/crafting.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../test-support/fake-bot/index.js";
import { closedHouse, fullHouseBesideASealedRoom, homePlot, insideHouse, setDoor } from "../test-support/home-house.js";
import { placeCarriedBlockNearby } from "../world/nearby-placement.js";
import { startOwnPlacement } from "../world/own-placement.js";
import { placeBlock } from "../world/placement.js";
import { setProtectedRegionsProvider } from "../world/protected-regions.js";
import type { ActionResult } from "./action.js";
import { beginCraftItem } from "./craft-item/index.js";
import { beginPlaceBlock } from "./place-block/place-block.js";
import { useTemporaryWorkstation, workstationOperations } from "./temporary-workstation.js";

/** `closedHouse` with its door empty: the bot, outside the east wall, sees none of its floor. */
const houseCells = () => setDoor(closedHouse(), "open");

const OUTSIDE = new Vec3(3.5, 62, 2.5);
const IN_THE_HOUSE = new Vec3(0.5, 62, 1.5);

function setHome(bot: Bot): void {
  setProtectedRegionsProvider(bot, () => [homePlot(undefined, bot.username)]);
}

/**
 * A navigation whose every walk ends in the house; `walks` counts them and holds what each may do to the world. Given
 * `cut`, the first walk is the one a reflex aborts.
 */
function walkingIn(bot: Bot, cut?: AbortController) {
  const walks = { count: 0, digs: [] as boolean[], places: [] as boolean[] };
  const navigation = {
    cancel: () => undefined,
    navigate: async ({ movements }: { movements: { allowDigging: boolean; allowPlacing: boolean } }) => {
      walks.count += 1;
      walks.digs.push(movements.allowDigging);
      walks.places.push(movements.allowPlacing);
      if (cut && walks.count === 1) {
        cut.abort(new Error("hunger reflex"));
        throw cut.signal.reason;
      }
      bot.entity.position = IN_THE_HOUSE.clone();
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  return { navigation, walks };
}

/** A temporary workstation's action that does nothing with it, and what its failure reads as. */
const used = async (): Promise<ActionResult> => ({ status: "succeeded" });
const unused = (error: string): ActionResult => ({ status: "failed", error });

const placements =({ server }: ReturnType<typeof createFakeBot>) => server.packets.filter((packet) => packet.name === "block_place").length;

function homeBot(carried: Record<string, number>, cells: Record<string, FakeCell> = houseCells(), position = OUTSIDE) {
  const harness = createFakeBot({
    cells, groundY: null, position: position.clone(), carried, gameMode: "creative",
    clock: createFakeClock({ mode: "mocked" }),
  });
  setHome(harness.bot);
  return harness;
}

test("place_block without coordinates walks to see into the house and puts the chest there", async () => {
  const { bot, clock } = homeBot({ chest: 1 });
  const { navigation, walks } = walkingIn(bot);
  const dependencies = { createMovements, navigate: navigation.navigate, placeBlock, placeNearby: placeCarriedBlockNearby };
  const run = beginPlaceBlock(bot, { blockName: "chest", target: null }, dependencies);
  using _timers = clock.install();
  const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);
  assert.equal(walks.count, 1);
  // The walk neither digs nor builds: a spot the doors do not lead to is left alone.
  assert.deepEqual([walks.digs, walks.places], [[false], [false]]);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(insideHouse(result.placement.target), true, JSON.stringify(result.placement.target));
});

test("a temporary furnace at home walks to see into the house and is set down there", async () => {
  const { bot, clock } = homeBot({ furnace: 1 });
  const { navigation, walks } = walkingIn(bot);
  using _timers = clock.install();
  const result = await clock.settle(
    useTemporaryWorkstation(
      bot, "furnace", { signal: new AbortController().signal }, workstationOperations(bot, navigation),
      used, unused,
    ),
    60_000,
  );
  assert.equal(walks.count, 1);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(insideHouse(result.workstation!.position), true, JSON.stringify(result.workstation));
});

test("a craft that places its carried table at home walks to see into the house and places it there", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, craftCalls, harness } = craftingBot(
    { crafting_table: 1, stick: 2, cobblestone: 3 }, false, [], { cells: houseCells(), groundY: null, clock },
  );
  bot.entity.position = OUTSIDE.clone();
  setHome(bot);
  const { navigation } = walkingIn(bot);
  // Where the bot stood when each placement packet went out: the table is in the house whether or not it went through a wall.
  const sentFrom: Vec3[] = [];
  harness.server.onPacket("block_place", () => sentFrom.push(bot.entity.position.clone()));
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stone_pickaxe", count: 1 }] }, () => {});
  using _timers = clock.install();
  const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(craftCalls, ["stone_pickaxe"]);
  const [table] = bot.findBlocks({ matching: bot.registry.blocksByName.crafting_table!.id, maxDistance: 8, count: 2 });
  assert.equal(insideHouse(table!), true, JSON.stringify(table));
  assert.equal(insideHouse(sentFrom[0]!.floored()), true, `placed from ${sentFrom[0]}`);
});

test("a reflex in the walk ends a place_block with nothing sent, and the next attempt walks again and places once", async () => {
  const harness = homeBot({ chest: 1 });
  const { bot, clock } = harness;
  const first = new AbortController();
  const { navigation, walks } = walkingIn(bot, first);
  const dependencies = { createMovements, navigate: navigation.navigate, placeBlock, placeNearby: placeCarriedBlockNearby };
  const run = beginPlaceBlock(bot, { blockName: "chest", target: null }, dependencies);
  using _timers = clock.install();
  await assert.rejects(clock.settle(run({ signal: first.signal }), 60_000), /hunger reflex/);
  assert.equal(placements(harness), 0);
  const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual([walks.count, placements(harness)], [2, 1]);
});

test("a reflex in the walk ends a temporary furnace with nothing sent, and the next attempt of the request sets it down once", async () => {
  const harness = homeBot({ furnace: 1 });
  const { bot, clock } = harness;
  const first = new AbortController();
  const { navigation } = walkingIn(bot, first);
  const hold = startOwnPlacement();
  const attempt = (signal: AbortSignal) =>
    useTemporaryWorkstation(
      bot, "furnace", { signal }, workstationOperations(bot, navigation),
      used, unused, hold,
    );
  using _timers = clock.install();
  await assert.rejects(clock.settle(attempt(first.signal), 60_000), /hunger reflex/);
  assert.equal(placements(harness), 0);
  const result = await clock.settle(attempt(new AbortController().signal), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.workstation?.keptAtHome, true);
  assert.equal(placements(harness), 1);
});

test("a reflex in the walk ends a craft with nothing made, and the next attempt places the table once and crafts", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, craftCalls, harness } = craftingBot(
    { crafting_table: 1, stick: 2, cobblestone: 3 }, false, [], { cells: houseCells(), groundY: null, clock },
  );
  bot.entity.position = OUTSIDE.clone();
  setHome(bot);
  const first = new AbortController();
  const { navigation } = walkingIn(bot, first);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stone_pickaxe", count: 1 }] }, () => {});
  using _timers = clock.install();
  await assert.rejects(clock.settle(run({ signal: first.signal }), 60_000), /hunger reflex/);
  assert.deepEqual([craftCalls, placements(harness)], [[], 0]);
  const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual([craftCalls, placements(harness)], [["stone_pickaxe"], 1]);
});

test("no walk to set a station down at home digs", async () => {
  const { bot, clock } = homeBot({ furnace: 1 }, fullHouseBesideASealedRoom(), IN_THE_HOUSE);
  const digs: boolean[] = [];
  // No route: every walk stops where it started.
  const navigation = {
    cancel: () => undefined,
    navigate: async ({ movements }: { movements: { allowDigging: boolean } }) => {
      digs.push(movements.allowDigging);
      return { status: "stopped", reason: "no path", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  using _timers = clock.install();
  await clock.settle(
    useTemporaryWorkstation(
      bot, "furnace", { signal: new AbortController().signal }, workstationOperations(bot, navigation),
      used, unused,
    ),
    60_000,
  );
  assert.ok(digs.length > 0);
  assert.deepEqual(digs.filter(Boolean), []);
});
