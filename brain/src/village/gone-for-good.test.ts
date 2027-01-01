// Tests of a bot this one waits on being gone for good (review 2026-12-28, votes-warehouse findings 1 and 2): a move's
// partner or an unfinished warehouse's builder that the player removed. A night off and a stop of all bots end nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { memoryNote, recall } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { AS_WAREHOUSE, builder, dayPasses, detail, holdsHome, pair, THEO_DOOR, village } from "./build-as-fixtures.test.ts";
import { ABSENCE_SEEN_MS } from "./gone-for-good.ts";
import { agreed, AYLA_DOOR, DIRK_DOOR, DIM, friends, journaled, MINUTE, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

/** The engine's `goneForGoodMinutes`: a day. */
const BOUND = 1_440 * MINUTE;

/** `ms` go by, then the bot reads a status. */
async function after(world: World, bot: Villager, ms: number): Promise<void> {
  world.time += ms;
  world.wall += ms;
  await bot.controller.atStatus(bot.snapshot());
}

/** What the brain of `bot` recalls at its next start, from the notes it saved. */
const recalled = (bot: Villager) => recall(bot.notes.map((memory) => memoryNote(memory).context).reverse(), { places: 8, lately: 5, farms: 4, times: 3 });

test("a host whose agreed mover is removed stops waiting once the mover is gone for good, not before", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  world.remove("Dirk");
  await after(world, ayla, 0);
  await after(world, ayla, BOUND - 1);
  assert.equal(ayla.note().pending?.partner, "Dirk", "a night, or nearly a day, ends nothing");
  await after(world, ayla, 2);
  assert.equal(ayla.note().pending, null);
  assert.equal(journaled(ayla).at(-1), "cancelled");
  assert.equal(ayla.events.at(-1)?.detail, "Dirk is gone for good", "the journal and the Moves list say why");
  assert.match(ayla.told.at(-1) ?? "", /^Dirk has been out of the game for a long time: you no longer wait for it, and the move you agreed is off; choose other work\.$/u);
  assert.equal(ayla.controller.factsFor("Finn").pending, false, "it may host or propose again");
});

test("a mover whose host is removed ends the move and gives back the host's rows", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  assert.equal(dirk.villageRows().length, 1);
  world.remove("Ayla");
  await after(world, dirk, 0);
  await after(world, dirk, BOUND + 1);
  await after(world, dirk, 0);
  assert.equal(dirk.note().pending, null);
  assert.equal(dirk.controller.pendingMove(), null);
  assert.deepEqual(dirk.villageRows(), []);
  assert.equal(dirk.controller.factsFor("Finn").pending, false, "it may propose again");
});

test("a partner seen again starts its absence anew", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  world.removed.add("Dirk");
  await after(world, ayla, 0);
  await after(world, ayla, BOUND - 1);
  world.removed.delete("Dirk");
  await after(world, ayla, 1);
  world.removed.add("Dirk");
  await after(world, ayla, 2);
  assert.equal(ayla.note().pending?.partner, "Dirk");
  assert.equal(ayla.note().away?.["dirk"], new Date(world.wall).toISOString());
});

test("a stop of all bots ends nothing, and a team started one bot at a time keeps its move", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  world.remove("Dirk");
  world.remove("Ayla");
  assert.deepEqual([ayla.note().pending?.partner, dirk.note().pending?.partner], ["Dirk", "Ayla"], "leaving the board ends no move");
  const next = new World(["Ayla", "Dirk"]);
  next.wall = world.wall + 3 * BOUND; // stopped for three days with both in the game
  next.removed.add("Dirk"); // not added yet
  const host = villager(next, "Ayla", { door: AYLA_DOOR });
  host.controller.load(recalled(ayla).village);
  await after(next, host, 0);
  await after(next, host, ABSENCE_SEEN_MS);
  assert.equal(host.note().pending?.partner, "Dirk", "its absence is counted from now");
});

test("a status that comes back after all bots were removed notes no partner away, so the next run starts no absence", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  const inFlight = ayla.snapshot();
  world.remove("Dirk");
  world.remove("Ayla");
  await ayla.controller.atStatus(inFlight);
  assert.equal(ayla.note().away, undefined);
  assert.equal(ayla.note().pending?.partner, "Dirk");
  // The next action: added back, both in the game, the move goes on.
  const back = villager(world, "Ayla", { door: AYLA_DOOR });
  back.controller.load(recalled(ayla).village);
  world.removed.clear();
  await after(world, back, 0);
  assert.equal(back.note().pending?.partner, "Dirk");
  assert.equal(back.note().away, undefined);
});

test("an absence noted before a restart is kept, and ends the move only after this run has looked a while", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  world.remove("Dirk");
  await after(world, ayla, 0);
  const next = new World(["Ayla", "Dirk"]);
  next.wall = world.wall + BOUND + 1;
  next.removed.add("Dirk");
  const host = villager(next, "Ayla", { door: AYLA_DOOR });
  host.controller.load(recalled(ayla).village);
  await after(next, host, 0);
  await after(next, host, ABSENCE_SEEN_MS - 1);
  assert.equal(host.note().pending?.partner, "Dirk", "a bot not added yet is given its time");
  await after(next, host, 1);
  assert.equal(host.note().pending, null);
});

for (const gone of ["mover", "host"] as const) {
  test(`a ${gone} added back after the other gave it up finds its own note gone`, async () => {
    const { world, ayla, dirk } = friends();
    await agreed(world, ayla, dirk);
    const [left, stayed] = gone === "mover" ? [dirk, ayla] : [ayla, dirk];
    world.remove(left.name);
    await after(world, stayed, 0);
    await after(world, stayed, BOUND + 1);
    assert.equal(stayed.note().pending, null);
    // The one added back is the same character: its note, its home and its land, on the same board.
    const comesBack = async (on: World) => {
      const back = villager(on, left.name, { door: gone === "mover" ? DIRK_DOOR : AYLA_DOOR, rates: { [stayed.name]: 70 } });
      back.controller.load(recalled(left).village);
      await after(on, back, 0);
      assert.equal(back.note().pending, null);
      assert.equal(back.told.at(-1), `${stayed.name} stopped waiting for you while you were away: the move you agreed is off; choose other work.`);
    };
    world.removed.delete(left.name);
    await comesBack(world);
    // And after a restart of both: the one that gave up says so from its own note.
    const next = new World([stayed.name, left.name]);
    next.wall = world.wall;
    const still = villager(next, stayed.name, { door: gone === "mover" ? AYLA_DOOR : DIRK_DOOR });
    still.controller.load(recalled(stayed).village);
    await comesBack(next);
  });
}

test("a move agreed again after a give-up is kept", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  world.removed.add("Dirk");
  await after(world, ayla, 0);
  await after(world, ayla, BOUND + 1);
  world.removed.delete("Dirk");
  await after(world, dirk, 0);
  assert.equal(dirk.note().pending, null, "the host's move is over, so its own is too");
  await agreed(world, ayla, dirk);
  await after(world, dirk, 0);
  await after(world, ayla, 0);
  assert.equal(dirk.note().pending?.partner, "Ayla");
  assert.equal(ayla.note().pending?.partner, "Dirk");
});

const WAREHOUSE: Position = { x: 21, y: 64, z: 17 };

/** Theo's warehouse stopped mid-build, noted by Ayla, then dropped by her once Theo is gone for good. */
async function droppedAfterBuilder() {
  const { world, ayla, theo } = pair();
  theo.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, builder(theo).context);
  await ayla.controller.atStatus(ayla.snapshot());
  world.remove("Theo");
  await dayPasses(world, [ayla]);
  return { world, ayla };
}

test("after the unfinished warehouse of a builder gone for good is dropped, a member builds the village's warehouse", async () => {
  const { world, ayla, theo } = pair();
  theo.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, builder(theo).context);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(ayla.controller.warehouse.known()?.builder, "Theo");
  world.remove("Theo");
  await dayPasses(world, [ayla]);
  const result = await runStep(AS_WAREHOUSE, builder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  assert.equal(ayla.controller.warehouse.known()?.builder, "Ayla");
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(ayla.controller.warehouse.known()?.builder, "Ayla", "the card of the builder gone for good does not come back");
});

test("after a drop, a third member knows the warehouse built next and is offered none, whatever the gone builder's card says", async () => {
  const doors = { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: { x: -21, y: 64, z: 0 } };
  const { world, bots } = village(["Ayla", "Theo", "Mo"], doors);
  const [ayla, theo, mo] = [bots.Ayla!, bots.Theo!, bots.Mo!];
  for (const [bot, others] of [[ayla, ["Theo", "Mo"]], [theo, ["Ayla", "Mo"]], [mo, ["Ayla", "Theo"]]] as const) {
    others.forEach((other, index) => holdsHome(bot, 50 + index, other, doors[other]));
  }
  theo.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, builder(theo).context);
  for (const bot of [ayla, mo]) await bot.controller.atStatus(bot.snapshot());
  world.remove("Theo");
  await dayPasses(world, [ayla, mo]);
  const result = await runStep(AS_WAREHOUSE, builder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  for (const bot of [ayla, mo, ayla, mo]) await bot.controller.atStatus(bot.snapshot());
  assert.deepEqual([ayla, mo].map((bot) => bot.controller.warehouse.known()?.builder), ["Ayla", "Ayla"]);
  assert.equal(mo.controller.warehouse.offered(), false);
});

test("after a drop, a status between a stopped build and its resume leaves the builder its own warehouse to finish", async () => {
  const { ayla } = await droppedAfterBuilder();
  const made = builder(ayla);
  ayla.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(AS_WAREHOUSE, made.context);
  await ayla.controller.atStatus(ayla.snapshot());
  const done = await runStep(AS_WAREHOUSE, made.context);
  assert.equal(done.status, "done", detail(done));
  assert.match(detail(done), /resumed your unfinished/u);
  assert.equal(ayla.controller.warehouse.known()?.builder, "Ayla");
});

test("after a drop, a status during the build marks the builder's own warehouse ready, not the gone builder's", async () => {
  const { ayla } = await droppedAfterBuilder();
  const { context } = builder(ayla, { signLines: async () => { await ayla.controller.atStatus(ayla.snapshot()); return ["Stores"]; } });
  const result = await runStep(AS_WAREHOUSE, context);
  assert.equal(result.status, "done", detail(result));
  const known = ayla.controller.warehouse.known();
  assert.deepEqual([known?.builder, known?.ready], ["Ayla", true]);
});

// Started again, the board empty: Theo's warehouse stands ready, Ayla is added back with her unfinished one.
for (const order of [["Ayla", "Theo"], ["Theo", "Ayla"]] as const) {
  test(`after a restart with ${order[0]} in first, both members end on the warehouse that is ready`, async () => {
    const { ayla, theo } = pair();
    const notes = [[ayla, { x: 0, y: 64, z: 17 }, false], [theo, { x: 21, y: 64, z: 17 }, true]] as const;
    for (const [bot, door, ready] of notes) {
      bot.memory.villagePlaces = { builder: bot.name, door, ...plotBox("warehouse", door), facing: "south", ready, stock: [], source: "built" };
    }
    const bots = { Ayla: ayla, Theo: theo };
    for (const name of order) await bots[name].controller.startRun(bots[name].snapshot());
    for (const bot of [ayla, theo, ayla]) await bot.controller.atStatus(bot.snapshot());
    assert.deepEqual([ayla, theo].map((bot) => [bot.controller.warehouse.known()?.builder, bot.controller.warehouse.known()?.ready]), [["Theo", true], ["Theo", true]]);
  });
}

/** Ayla, a member of Theo's village, told of the warehouse Theo reserved south of Theo's home, `ready` or not. */
async function toldOfWarehouse(ready: boolean) {
  const world = new World(["Ayla", "Theo"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, tastes: { loves: [], likes: ["building"], dislikes: [], hates: [] } });
  const home = plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true });
  ayla.memory.areas.push(home);
  ayla.runtime.areas.push(home);
  const told = { builder: "Theo", door: WAREHOUSE, facing: "south" as const, ...plotBox("warehouse", WAREHOUSE), template: "medieval-small", ready, stock: [] };
  world.board.join("Theo", {}); // a card comes from a bot on the board
  world.board.tell("Theo", "Ayla", { owner: "Theo", dimension: DIM, door: { x: 21, y: 64, z: 0 }, temporary: false, houses: [], plots: [], warehouse: told });
  await ayla.controller.atStatus(ayla.snapshot());
  assert.equal(ayla.controller.warehouse.known()?.ready, ready);
  assert.ok(ayla.villageRows().some((row) => row.plot?.kind === "warehouse"));
  return { world, ayla };
}

test("a warehouse left unfinished by a builder gone for good is dropped with its row, and another may be built", async () => {
  const { world, ayla } = await toldOfWarehouse(false);
  world.remove("Theo");
  await after(world, ayla, 0);
  await after(world, ayla, BOUND - 1);
  assert.equal(ayla.controller.warehouse.known()?.builder, "Theo");
  assert.equal(ayla.controller.warehouse.offered(), false);
  world.time += 2;
  world.wall += 2;
  await Promise.all([ayla.controller.atStatus(ayla.snapshot()), ayla.controller.atStatus(ayla.snapshot())]); // both find the builder gone
  await after(world, ayla, 0); // the builder's last card is still on the board
  assert.equal(ayla.controller.warehouse.known(), null);
  assert.deepEqual(ayla.villageRows().filter((row) => row.plot?.kind === "warehouse"), []);
  assert.deepEqual(ayla.runtime.areas.filter((row) => row.plot?.kind === "warehouse"), [], "released in the store too");
  assert.deepEqual(ayla.memory.villageWarehouseEnded, [{ ended: WAREHOUSE, builder: "Theo" }]);
  assert.equal(ayla.controller.warehouse.offered(), true);
  assert.deepEqual(ayla.built, [{ kind: "village", event: "warehouse_dropped", detail: "Theo's, unfinished, at x=21 y=64 z=17" }]);
});

/** `relayed`: the builder told Ayla it was not ready; only another member passes the ready word on. */
for (const relayed of [false, true]) {
  test(`a ready warehouse stays when its builder is gone for good${relayed ? ", ready by another member's word only" : ""}`, async () => {
    const { world, ayla } = await toldOfWarehouse(!relayed);
    if (relayed) {
      const mos = plotRow(51, "home", { x: 42, y: 64, z: 0 }, "Mo", { village: true });
      ayla.memory.areas.push(mos);
      ayla.runtime.areas.push(mos);
      const warehouse ={ builder: "Theo", door: WAREHOUSE, facing: "south" as const, ...plotBox("warehouse", WAREHOUSE), ready: true, stock: [] };
      world.board.tell("Mo", "Ayla", { owner: "Mo", dimension: DIM, door: { x: 21, y: 64, z: 0 }, temporary: false, houses: [], plots: [], warehouse });
      await after(world, ayla, 0);
      assert.equal(ayla.controller.warehouse.known()?.ready, true, "Mo's word is read");
    }
    world.remove("Theo");
    await after(world, ayla, 0);
    await after(world, ayla, BOUND + 1);
    await after(world, ayla, 0);
    assert.equal(ayla.controller.warehouse.known()?.builder, "Theo");
    assert.ok(ayla.villageRows().some((row) => row.plot?.kind === "warehouse"));
  });
}
