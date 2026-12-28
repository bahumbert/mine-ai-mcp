// A warehouse that ended never comes back (collaboration S3, review of the repairs, finding 1): every end is kept and told,
// a relayed word of a gone teller is not taken, and a bot notes its own standing warehouse again once it knows none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeContainerOwner } from "../../../src/world/chest-owner.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { plotBoxesFor } from "../../../src/world/protected-regions.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import type { LandCard, WarehouseTold } from "./card.ts";
import { AS_WAREHOUSE, builder, holdsHome, laterHome, noted,pair, recalledAfter, THEO_DOOR, village, warehousePlotsOf } from "./build-as-fixtures.test.ts";
import { houseClaims } from "./land.ts";
import type { EndedWarehouse, WarehouseNote } from "./places-note.ts";
import { VillageRows } from "./rows.ts";
import { AYLA_DOOR, cardOf, claimAt, DIM, plotRow, type Villager, type World } from "./village-fixtures.test.ts";
import { usableWarehouse } from "./warehouse.ts";

const AYLAS = { x: 0, y: 64, z: -17 };
const THEOS = { x: 21, y: 64, z: -17 };
const MO_DOOR = { x: 42, y: 64, z: 0 };

const toldOf = (name: string, door: { x: number; y: number; z: number }, word: Partial<WarehouseTold> = {}): WarehouseTold =>
  ({ builder: name, door, facing: "south", ...plotBox("warehouse", door), ready: true, stock: [], ...word });

const othersRows = (bot: Villager) => bot.memory.areas.filter((area) => area.plot?.kind === "warehouse" && area.owner !== bot.name).map((area) => area.owner);

/** Ayla, Theo and Mo, members of one village, with Ayla's ready warehouse known to all three. */
async function threeWithAylas() {
  const { world, bots } = village(["Ayla", "Theo", "Mo"], { Ayla: AYLA_DOOR, Theo: THEO_DOOR, Mo: MO_DOOR });
  const { Ayla: ayla, Theo: theo, Mo: mo } = bots as Record<"Ayla" | "Theo" | "Mo", Villager>;
  holdsHome(ayla, 50, "Theo", THEO_DOOR);
  holdsHome(ayla, 51, "Mo", MO_DOOR);
  holdsHome(theo, 50, "Ayla", AYLA_DOOR);
  holdsHome(theo, 51, "Mo", MO_DOOR);
  holdsHome(mo, 50, "Theo", THEO_DOOR);
  holdsHome(mo, 51, "Ayla", AYLA_DOOR);
  ayla.controller.warehouse.reserved(toldOf("Ayla", AYLAS, { ready: false }), DIM);
  ayla.controller.warehouse.built(AYLAS);
  await status(theo, mo);
  return { world, ayla, theo, mo };
}

async function status(...bots: readonly Villager[]): Promise<void> {
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
}

function startsNext(world: World, theo: Villager, ready: boolean): void {
  world.wall += 60_000;
  theo.controller.warehouse.reserved(toldOf("Theo", THEOS, { ready: false }), DIM);
  if (ready) theo.controller.warehouse.built(THEOS);
}

for (const ready of [false, true]) {
  for (const mo of ["busy", "gone from the board"] as const) {
    test(`three bots: Ayla's warehouse ends, only Theo reads it and ${ready ? "finishes" : "starts"} the next with Mo ${mo}: Theo's stands on all who play`, async () => {
      const village = await threeWithAylas();
      const { world, ayla, theo } = village;
      assert.equal(noted(village.mo)?.builder, "Ayla", "the scene: Mo's last card tells Ayla's as ready");
      ayla.controller.warehouse.released(AYLAS);
      await status(theo);
      assert.equal(noted(theo), null, "Theo read the end");
      if (mo === "gone from the board") world.remove("Mo");
      startsNext(world, theo, ready);
      await status(theo);
      assert.equal(noted(theo)?.builder, "Theo", "Mo's stale card does not replace Theo's own");
      const playing = mo === "busy" ? [ayla, village.mo, theo] : [ayla, theo];
      await status(...playing);
      await status(...playing);
      for (const bot of playing) {
        assert.equal(noted(bot)?.builder, "Theo", `${bot.name} knows Theo's`);
        assert.deepEqual(othersRows(bot), bot === theo ? [] : ["Theo"], `${bot.name}'s warehouse rows`);
      }
    });
  }
}

test("an end is passed on beside the next warehouse, and only its builder's word at that door clears it", async () => {
  const { world, ayla, theo, mo } = await threeWithAylas();
  const end = { ended: AYLAS, builder: "Ayla", begun: noted(ayla)!.begun };
  ayla.controller.warehouse.released(AYLAS);
  await status(theo);
  assert.deepEqual(recalledAfter(theo, null).villageWarehouseEnded, [end], "a restart reads back which one ended");
  startsNext(world, theo, false);
  assert.deepEqual(world.board.cardOf("Mo", "Theo")?.warehouseEnded, [end], "told beside Theo's own");
  assert.equal(world.board.cardOf("Mo", "Theo")?.warehouse?.builder, "Theo");
  // Ayla builds there again: her own word brings it back, on herself and on a reader.
  const theos = { ended: THEOS, builder: "Theo", begun: noted(theo)!.begun };
  theo.controller.warehouse.released(THEOS);
  await status(ayla, mo);
  world.wall += 60_000;
  ayla.controller.warehouse.reserved(toldOf("Ayla", AYLAS, { ready: false }), DIM);
  await status(mo);
  assert.equal(noted(mo)?.builder, "Ayla", "the end of the first one says nothing of the one built there since");
  assert.deepEqual(mo.memory.villageWarehouseEnded, [theos], "the other builder's end stays");
  assert.deepEqual(ayla.memory.villageWarehouseEnded, [theos]);
});

// A member's word of an end is as good as the builder's: it names the one that ended (look at the warehouse, finding 2).
for (const { of, notedBegun, dropped } of [{ of: "the one noted", notedBegun: 2, dropped: true }, { of: "one begun after the one noted", notedBegun: 1, dropped: true }, { of: "one begun before the one noted", notedBegun: 3, dropped: false }]) {
  test(`a member's end of ${of}, its builder not in the game: the note is ${dropped ? "dropped" : "kept"}`, async () => {
    const { board, memory, read } = reader([HERE], { ...toldOf("Ann", HERE, { begun: notedBegun }), source: "told", dimension: DIM });
    board.join("Bo", {});
    board.tell("Bo", "Dirk", cardOf("Bo", { warehouseEnded: [{ ended: HERE, builder: "Ann", begun: 2 }] }));
    await read("Bo");
    assert.equal(memory.villagePlaces?.builder, dropped ? undefined : "Ann");
  });
}

for (const { said, begun, ready } of [{ said: "of the one noted", begun: 1, ready: true }, { said: "with no time it was begun", begun: undefined, ready: false }]) {
  test(`a member's "ready" ${said} ${ready ? "makes" : "does not make"} a told unfinished warehouse ready`, async () => {
    const { board, memory, read } = reader([HERE], { ...toldOf("Ann", HERE, { ready: false, begun: 1 }), source: "told", dimension: DIM });
    board.join("Bo", {});
    board.tell("Bo", "Dirk", cardOf("Bo", { warehouse: toldOf("Ann", HERE, begun === undefined ? {} : { begun }) }));
    await read("Bo");
    assert.equal(memory.villagePlaces?.ready, ready);
  });
}

// Whatever `begun` its note came to hold, the builder has released what stands there now.
test("a builder's release covers its warehouse there whatever begun its note holds", async () => {
  const { ayla, theo } = await threeWithAylas();
  ayla.memory.villagePlaces = { ...noted(ayla)!, begun: 1 };
  ayla.controller.warehouse.released(AYLAS);
  await status(theo);
  assert.equal(noted(theo), null);
});

test("the old end of the first one does not hide the row of the one built anew on its door", async () => {
  const { board, memory, read } = reader([HERE]);
  memory.villageWarehouseEnded = [{ ended: HERE, builder: "Tom", begun: 1 }];
  board.join("Tom", {});
  board.tell("Tom", "Dirk", cardOf("Tom", { warehouse: toldOf("Tom", HERE, { begun: 5 }) }));
  await read("Tom");
  assert.deepEqual(memory.villageWarehouseEnded, [], "it stands there: no end at that door is passed on");
  memory.villagePlaces = null; // another's older one took the note and ended since
  board.leave("Tom");
  await read(); // only the row is left to read
  assert.equal((memory.villagePlaces as WarehouseNote | null)?.builder, "Tom");
});

test("a builder's own word clears the end at its door though an older warehouse holds it back", async () => {
  const { world, theo, mo } = await threeWithAylas();
  mo.memory.villageWarehouseEnded = [{ ended: THEOS, builder: "Theo" }];
  theo.memory.villagePlaces = null;
  startsNext(world, theo, false);
  await status(mo);
  assert.equal(noted(mo)?.builder, "Ayla", "Ayla's ready one stays noted");
  assert.deepEqual(mo.memory.villageWarehouseEnded, [], "Theo builds there: the end is over");
});

// The same door, begun again: what was said of the first one says nothing of the second (look at the warehouse, finding 1).
for (const read of ["that read the release", "that missed it"] as const) {
  test(`a warehouse built anew on the same door is unfinished to a member ${read}, whatever a busy one still tells`, async () => {
    const { world, ayla, theo, mo } = await threeWithAylas();
    ayla.controller.warehouse.released(AYLAS);
    if (read === "that read the release") await status(theo);
    world.wall += 60_000;
    ayla.controller.warehouse.reserved(toldOf("Ayla", AYLAS, { ready: false }), DIM);
    await status(theo);
    await status(theo, ayla);
    assert.ok(world.board.cardOf("Theo", "Mo")?.warehouse?.ready, "the scene: Mo's card still tells the first one, ready");
    assert.deepEqual([noted(theo)?.ready, noted(ayla)?.ready], [false, false]);
    assert.equal(usableWarehouse(theo.controller.warehouse, theo.memory.areas, DIM), null, "no one is offered to store before it");
    // The next action from there: finished, it is ready for the member, and Mo's stale card changes nothing.
    ayla.controller.warehouse.built(AYLAS);
    await status(theo, mo);
    assert.deepEqual([noted(theo)?.ready, noted(mo)?.ready, noted(mo)?.begun], [true, true, noted(ayla)?.begun]);
  });
}

test("a member's word that its own unfinished warehouse is ready is not taken", async () => {
  const { board, memory, read } = reader([HERE], { ...toldOf("Dirk", HERE, { ready: false, begun: 1 }), source: "built", dimension: DIM });
  board.join("Bo", {});
  board.tell("Bo", "Dirk", cardOf("Bo", { warehouse: toldOf("Dirk", HERE, { begun: 1 }) }));
  await read("Bo");
  assert.equal(memory.villagePlaces?.ready, false);
});

test("a row's warehouse is not taken as standing while its builder is listed, though not yet on the board", async () => {
  const { memory, read, areas, others } = reader([HERE]);
  areas.push(plotRow(300, "warehouse", HERE, "Tom", { village: true }));
  others.push("Tom");
  await read();
  assert.deepEqual([memory.villagePlaces?.builder, memory.villagePlaces?.ready], ["Tom", false]);
  others.length = 0;
  await read();
  assert.equal(memory.villagePlaces?.ready, true, "removed: no card of it will come");
});

/** A member's home beside each door: the land a warehouse there touches. */
const landBeside = (...doors: readonly { x: number; y: number; z: number }[]) => doors.map((door, index) => plotRow(201 + index, "home", { ...door, z: -17 }, "Mo", { village: true }));

function reader(doors: readonly { x: number; y: number; z: number }[], villagePlaces: WarehouseNote | null = null) {
  const runtime = new FakeRuntime();
  const areas = landBeside(...doors);
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const memory = { areas, claims: [], home: null, places: [], villagePlaces, villageWarehouseEnded: [] as readonly EndedWarehouse[], villageFree: { houses: [], ended: [] }, villageClaim: null, memorize: async () => true, rememberOwnOutcome: () => undefined };
  /** The other bots listed in the game, whether on the board or not. */
  const others: string[] = [];
  const rows = new VillageRows({ self: "Dirk", board, runtime, memory, otherAgents: () => others, journal: () => undefined, log: () => undefined });
  const read = (...owners: string[]) => rows.writeCards(DIM, () => ({ owners, moveTo: null }));
  return { board, memory, read, areas, others };
}

const HERE = { x: 20, y: 64, z: 0 };

// Only the builder ends its warehouse, and it writes its last card at each end: a gone one's word of its own finished one
// is true still (look at the warehouse, finding 3).
for (const ready of [true, false]) {
  test(`a gone builder's word of its own ${ready ? "finished" : "unfinished"} warehouse, not noted yet: ${ready ? "taken, with its row" : "not taken"}`, async () => {
    const { board, memory, read, areas } = reader([HERE]);
    board.tell("Tom", "Dirk", cardOf("Tom", { warehouse: toldOf("Tom", HERE, { ready }) }));
    await read("Tom");
    assert.equal(memory.villagePlaces?.ready, ready ? true : undefined);
    assert.deepEqual(areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.owner), ready ? ["Tom"] : []);
  });
}

for (const row of [
  { when: "on the board and not noted: taken", isHere: true, noted: false, counts: true },
  { when: "gone and noted already: taken", isHere: false, noted: true, counts: true },
  { when: "gone and not noted: neither noted nor written", isHere: false, noted: false, counts: false },
]) {
  test(`a member's relayed word of a warehouse, the member ${row.when}`, async () => {
    const { board, memory, read, areas } = reader([HERE], row.noted ? { ...toldOf("Tom", HERE, { ready: false }), source: "relayed" } : null);
    if (row.isHere) board.join("Bo", {});
    board.tell("Bo", "Dirk", cardOf("Bo", { warehouse: toldOf("Tom", HERE) }));
    await read("Bo");
    assert.equal(memory.villagePlaces?.ready, row.counts ? true : undefined);
    assert.equal(areas.some((area) => area.plot?.kind === "warehouse"), row.counts);
  });
}

// One builder at two doors and another builder: the builder's newest unfinished one, its older ready one passed on stale,
// and the other's ready one, younger than the old. The end told beside the newest takes the old one out, in any order.
const OLD = { x: 20, y: 64, z: 0 };
const NEW = { x: 60, y: 64, z: 0 };
const OTHERS = { x: 100, y: 64, z: 0 };
const WORDS: Readonly<Record<string, LandCard>> = {
  Ann: cardOf("Ann", { warehouse: toldOf("Ann", NEW, { ready: false, begun: 3 }), warehouseEnded: [{ ended: OLD, builder: "Ann" }] }),
  Bo: cardOf("Bo", { warehouse: toldOf("Ann", OLD, { begun: 1 }) }),
  Tom: cardOf("Tom", { warehouse: toldOf("Tom", OTHERS, { begun: 2 }) }),
};

for (const order of [["Ann", "Bo", "Tom"], ["Ann", "Tom", "Bo"], ["Bo", "Ann", "Tom"], ["Bo", "Tom", "Ann"], ["Tom", "Ann", "Bo"], ["Tom", "Bo", "Ann"]]) {
  test(`three words of two builders read in the order ${order.join(", ")}: the other's ready one stands`, async () => {
    const { board, memory, read, areas } = reader([OLD, NEW, OTHERS]);
    for (const teller of order) {
      board.join(teller, {});
      board.tell(teller, "Dirk", WORDS[teller]!);
    }
    await read(...order);
    await read(...order);
    assert.deepEqual([memory.villagePlaces?.builder, memory.villagePlaces?.door], ["Tom", OTHERS]);
    assert.deepEqual(areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.owner), ["Tom"]);
  });
}

// The last card of a builder that left is older than an end told since at its door (look at the warehouse notes, S1); one at
// the same `begun` is a drop's, and the builder finished that one before it left.
for (const { end, begun, taken } of [{ end: "later than its card", begun: 2, taken: false }, { end: "with no time", begun: undefined, taken: false }, { end: "at the same begun", begun: 1, taken: true }]) {
  test(`a gone builder's old card, an end ${end} known: the warehouse is ${taken ? "noted" : "not noted again"}`, async () => {
    const { board, memory, read } = reader([HERE]);
    board.join("Bo", {});
    board.tell("Tom", "Dirk", cardOf("Tom", { warehouse: toldOf("Tom", HERE, { begun: 1 }) }));
    board.tell("Bo", "Dirk", cardOf("Bo", { warehouseEnded: [{ ended: HERE, builder: "Tom", ...(begun !== undefined && { begun }) }] }));
    for (const order of [["Bo", "Tom"], ["Tom", "Bo"], ["Bo", "Tom"]]) await read(...order);
    assert.equal(memory.villagePlaces?.builder, taken ? "Tom" : undefined);
  });
}

// A drop tells its end with the `begun` of the warehouse, and its builder come back goes on with that one (S3). Only an
// unfinished one is dropped, so a finished one stays though its builder left again.
for (const { end, begun, here, ready, kept } of [
  { end: "at its begun, its builder on the board", begun: 1, here: true, ready: false, kept: true },
  { end: "of a later release, its builder on the board", begun: 2, here: true, ready: false, kept: false },
  { end: "at its begun, it unfinished and its builder gone", begun: 1, here: false, ready: false, kept: false },
  { end: "at its begun, it finished and its builder gone", begun: 1, here: false, ready: true, kept: true },
]) {
  test(`a member's end ${end}: the warehouse its builder's card tells ${kept ? "stays noted, with its row" : "ends"}`, async () => {
    const { board, memory, read, areas } = reader([HERE], { ...toldOf("Ann", HERE, { ready, begun: 1 }), source: "told", dimension: DIM });
    for (const name of here ? ["Ann", "Bo"] : ["Bo"]) board.join(name, {});
    board.tell("Ann", "Dirk", cardOf("Ann", { warehouse: toldOf("Ann", HERE, { ready, begun: 1 }) }));
    await read("Ann");
    board.tell("Bo", "Dirk", cardOf("Bo", { warehouseEnded: [{ ended: HERE, builder: "Ann", begun }] }));
    await read("Ann", "Bo");
    assert.equal(memory.villagePlaces?.builder, kept ? "Ann" : undefined);
    assert.equal(areas.some((area) => area.plot?.kind === "warehouse"), kept);
  });
}

// The wall clock may be set back: what a bot tells of its own warehouse stays in the order it told it (S2).
test("released after the wall clock went back: the members drop it, and their word does not give it back", async () => {
  const { world, ayla, theo } = await threeWithAylas();
  world.wall -= 3_600_000;
  ayla.controller.warehouse.released(AYLAS);
  await status(theo, ayla);
  await status(theo, ayla);
  assert.deepEqual([noted(theo), noted(ayla)], [null, null]);
});

test("built anew after the clock went back: unfinished to all, whatever a member still tells of the first one", async () => {
  const { world, ayla, theo } = await threeWithAylas();
  ayla.controller.warehouse.released(AYLAS);
  world.wall -= 3_600_000;
  ayla.controller.warehouse.reserved(toldOf("Ayla", AYLAS, { ready: false }), DIM);
  await status(theo);
  await status(theo, ayla);
  assert.deepEqual([noted(theo)?.ready, noted(ayla)?.ready], [false, false]);
});

/** The chest of another's in a warehouse, not placed by the reader: what it stored there. Null: it may take from it. */
function chestOwner(owner: string, door: { x: number; y: number; z: number }, areas: readonly ProtectedArea[]): string | null {
  const claim = { ...claimAt(owner, door), door, own: false, claimedAt: "2026-12-24T00:00:00.000Z" };
  return judgeContainerOwner([claim], [{ x: door.x + 1, y: door.y, z: door.z + 1 }], [], () => false, plotBoxesFor(areas));
}

// Two villages meet: both warehouses stand, the older is the village's. The other keeps its village row on those who read
// its builder, or its sign's claim reads as its builder's house: a home of theirs there, and their chests shut.
for (const order of [["Ann", "Tom"], ["Tom", "Ann"]]) {
  test(`a superseded warehouse that stands stays a warehouse to a member, read in the order ${order.join(", ")}: no house, its chests open`, async () => {
    const { board, memory, read, areas } = reader([HERE, OTHERS]);
    for (const [teller, door, begun] of [["Ann", HERE, 1], ["Tom", OTHERS, 2]] as const) {
      board.join(teller, {});
      board.tell(teller, "Dirk", cardOf(teller, { warehouse: toldOf(teller, door, { begun }) }));
    }
    assert.equal(chestOwner("Tom", OTHERS, []), "Tom", "the scene: with no village row the judge holds the chest to be Tom's");
    await read(...order);
    await read(...order);
    assert.equal(memory.villagePlaces?.builder, "Ann", "the older one is the village's");
    assert.deepEqual(houseClaims([claimAt("Tom", OTHERS)], areas, DIM), [], "Tom's sign is no house of Tom's");
    assert.equal(chestOwner("Tom", OTHERS, areas), null);
    // The next action from there: Tom releases it, and its row goes.
    board.tell("Tom", "Dirk", cardOf("Tom", { warehouseEnded: [{ ended: OTHERS, builder: "Tom" }] }));
    await read("Tom");
    assert.equal(chestOwner("Tom", OTHERS, areas), "Tom");
    assert.equal(memory.villagePlaces?.builder, "Ann");
  });
}

// A row says nothing of `ready`: with its builder removed no card ever will, and it stands all the same.
test("a superseded warehouse whose builder was removed is noted as standing once the older one ends", async () => {
  const { board, memory, read, others } = reader([HERE, OTHERS]);
  others.push("Ann", "Tom");
  for (const [teller, door, begun] of [["Ann", HERE, 1], ["Tom", OTHERS, 2]] as const) {
    board.join(teller, {});
    board.tell(teller, "Dirk", cardOf(teller, { warehouse: toldOf(teller, door, { begun }) }));
  }
  await read("Ann", "Tom");
  board.tell("Ann", "Dirk", cardOf("Ann", { warehouseEnded: [{ ended: HERE, builder: "Ann" }] }));
  await read("Ann");
  assert.deepEqual([memory.villagePlaces?.builder, memory.villagePlaces?.ready], ["Tom", false], "its builder is listed: its own word will say");
  board.leave("Tom");
  others.splice(others.indexOf("Tom"), 1);
  await read("Ann");
  assert.deepEqual([memory.villagePlaces?.builder, memory.villagePlaces?.ready], ["Tom", true]);
});

// Ann's first one ended, she built there again, and the older of another village is the one noted: a member that missed
// the rebuild still tells the old end.
test("an old end passed on by a member releases nothing of the warehouse its builder's own card tells at that door", async () => {
  const { board, read, areas } = reader([HERE, OTHERS], { ...toldOf("Tom", OTHERS, { begun: 1 }), source: "told", dimension: DIM });
  for (const name of ["Ann", "Bo"]) board.join(name, {});
  board.tell("Ann", "Dirk", cardOf("Ann", { warehouse: toldOf("Ann", HERE, { begun: 2 }) }));
  await read("Ann");
  board.tell("Bo", "Dirk", cardOf("Bo", { warehouseEnded: [{ ended: HERE, builder: "Ann", begun: 1 }] }));
  await read("Ann", "Bo");
  assert.deepEqual(areas.filter((area) => area.plot?.kind === "warehouse").map((area) => area.owner), ["Ann"], "a row says no begun: the builder's card does");
});

/** Theo builds its warehouse (remembered as the game build remembers it), then notes Ayla's older one instead. */
async function theoSuperseded({ readBefore = false } = {}) {
  const { world, ayla, theo } = pair();
  world.board.join("Ayla", {});
  world.board.join("Theo", {});
  const made = builder(theo, { remember: (place) => theo.memory.places.push(place) });
  const built = await runStep(AS_WAREHOUSE, made.context);
  assert.equal(built.status, "done", JSON.stringify(built));
  if (readBefore) await status(ayla);
  const own = noted(theo)!;
  const plot = warehousePlotsOf(theo)[0]!;
  assert.ok(theo.memory.areas.some((area) => area.regionId === plot.regionId), "the scene: it holds its own plot row");
  const older = { x: 0, y: 64, z: -17 };
  ayla.controller.warehouse.reserved(toldOf("Ayla", older, { ready: false }), DIM);
  ayla.controller.warehouse.built(older);
  world.board.tell("Ayla", "Theo", { ...world.board.cardOf("Theo", "Ayla")!, warehouse: toldOf("Ayla", older, { begun: own.begun! - 1 }) });
  await status(theo);
  assert.equal(noted(theo)?.builder, "Ayla", "the scene: the older one took the note");
  return { world, ayla, theo, own, plot, older };
}

test("a member may use a superseded warehouse whose builder was removed, once the older one ends", async () => {
  const { world, ayla, older } = await theoSuperseded({ readBefore: true });
  assert.ok(othersRows(ayla).includes("Theo"), "the scene: it holds the row of Theo's finished one");
  world.remove("Theo");
  ayla.controller.warehouse.released(older);
  await status(ayla);
  assert.equal(usableWarehouse(ayla.controller.warehouse, ayla.memory.areas, DIM)?.builder, "Theo");
});

test("a bot that holds its own standing warehouse notes it again, ready and told, once the one that superseded it ends", async () => {
  const { world, ayla, theo, own, older } = await theoSuperseded();
  ayla.controller.warehouse.released(older);
  await status(theo);
  assert.deepEqual([noted(theo)?.builder, noted(theo)?.door, noted(theo)?.ready, noted(theo)?.source], ["Theo", own.door, true, "built"]);
  // Named from now: an end told before this, of one it had there earlier, says nothing of it.
  assert.equal(noted(theo)?.begun, world.wall);
  assert.equal(noted(theo)?.facing, own.facing);
  assert.equal(noted(theo)?.template, own.template);
  await status(ayla);
  assert.equal(noted(ayla)?.builder, "Theo", "the members hear of it again");
  assert.equal(world.board.cardOf("Ayla", "Theo")?.warehouse !== undefined, true);
});

for (const { when, arrange } of [
  { when: "it released its plot", arrange: (theo: Villager, plot: { regionId: number }) => { theo.memory.areas.splice(theo.memory.areas.findIndex((area) => area.regionId === plot.regionId), 1); } },
  { when: "it is building there anew", arrange: (theo: Villager, plot: { regionId: number; plot?: { centre: { x: number; y: number; z: number } } }) => { theo.memory.building.unfinished = { kind: "small medieval house", as: "warehouse", site: { door: plot.plot!.centre, facing: "south" }, part: 1 }; } },
  { when: "a new one there waits behind a later home", arrange: (theo: Villager, plot: { regionId: number; plot?: { centre: { x: number; y: number; z: number } } }) => { theo.memory.building.unfinished = laterHome({ kind: "small medieval house", as: "warehouse", site: { door: plot.plot!.centre, facing: "south" }, part: 1 }); } },
]) {
  test(`a bot does not note its own warehouse again once ${when}`, async () => {
    const { ayla, theo, plot, older } = await theoSuperseded();
    arrange(theo, plot);
    ayla.controller.warehouse.released(older);
    await status(theo);
    assert.equal(noted(theo), null);
  });
}

test("its own warehouse noted again after the clock went back is named past the ends it told", async () => {
  const { world, ayla, theo, older } = await theoSuperseded();
  const ahead = world.wall + 3_600_000;
  theo.memory.villageWarehouseEnded = [{ ended: NEW, builder: "Theo", begun: ahead }];
  ayla.controller.warehouse.released(older);
  await status(theo);
  assert.equal(noted(theo)?.begun, ahead + 1);
});

test("its own superseded warehouse, released, is told ended, whatever places it still remembers", async () => {
  const { world, theo, own, plot } = await theoSuperseded();
  theo.memory.areas.splice(theo.memory.areas.findIndex((area) => area.regionId === plot.regionId), 1);
  theo.memory.places.length = 0;
  theo.controller.warehouse.released(own.door);
  assert.equal(noted(theo)?.builder, "Ayla", "the note of the standing one stays");
  // Its note no longer says when that one was begun: the end covers whatever it began there before now.
  assert.deepEqual(world.board.cardOf("Ayla", "Theo")?.warehouseEnded, [{ ended: own.door, builder: "Theo", begun: world.wall }]);
});
