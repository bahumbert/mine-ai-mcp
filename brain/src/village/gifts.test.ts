// The relation events (collaboration S3 D9): the receiver alone scores a `gift_received` of the member that built the free
// house it claimed (once, kept in its places note), stored in the warehouse what it took from it (once a storer each
// window), or cared for it (once a care). The events come the way the bot gets them: the claim from its free houses, a
// store from the card a member tells, a care from the board's care book as its items reach the bag.
import assert from "node:assert/strict";
import test from "node:test";
import { memoryNote, recall } from "../memory.ts";
import type { Memory } from "../memory.ts";
import type { ItemCount } from "../relations/types.ts";
import { look, pair } from "../relations/trade-pair-fixtures.test.ts";
import { testPersona } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import { createVillage } from "./controller.ts";
import { freeHousesOf, type FreeHouseNote } from "./places-note.ts";
import { AYLA_DOOR, DIM, homeAt, MINUTE, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";

const DOOR = { x: 40, y: 64, z: 0 };
const bread = (count: number): ItemCount[] => [{ item: "bread", count }];
const scorers = (bot: Villager): string[] => bot.gifted.map(([partner]) => partner);

/** Theo's free house at {@link DOOR}, as his card told it. */
const FREE: FreeHouseNote = { builder: "Theo", door: DOOR, facing: "south", min: { x: 38, y: 64, z: -1 }, max: { x: 42, y: 67, z: 3 }, template: "medieval-small", materials: {}, dimension: DIM };

/** Ayla and her village: each of the others holds her village row, so what they store is told to her. */
function village(...others: readonly string[]) {
  const world = new World(["Ayla", ...others]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const members = others.map((name, index) => {
    const member = villager(world, name, { door: { x: 21 * (index + 1), y: 64, z: 0 } });
    member.memory.areas.push(plotRow(60, "home", AYLA_DOOR, "Ayla", { village: true }));
    return member;
  });
  return { world, ayla, members };
}

const lastPlacesNote = (bot: Villager): Extract<Memory, { kind: "village_places" }> => {
  const note = bot.notes.findLast((memory) => memory.kind === "village_places");
  assert.ok(note?.kind === "village_places", "a places note was saved");
  return note;
};

test("a claimed free house is a gift of its builder, scored once, also after a restart; a player's house, of no builder, is none", () => {
  const { ayla } = village();
  ayla.memory.villageFree = { houses: [FREE], ended: [] };
  ayla.controller.freeHouses.claimed(DOOR, "Theo");
  ayla.controller.freeHouses.claimed(DOOR, "Theo");
  ayla.controller.freeHouses.claimed({ x: 80, y: 64, z: 0 }, undefined);
  assert.deepEqual(ayla.gifted, [["Theo", "built the free house you claimed"]]);
  // A later free house writes the note again: the claim stays scored in it.
  ayla.controller.freeHouses.built({ builder: "Ayla", door: { x: 0, y: 64, z: 40 }, facing: "south", min: { x: -2, y: 64, z: 39 }, max: { x: 2, y: 67, z: 43 }, materials: {} }, DIM);
  const recalled = recall([memoryNote(lastPlacesNote(ayla)).context], { places: 8, lately: 5, farms: 4, times: 3 });
  const again = village().ayla;
  again.memory.villageFree = recalled.villageFree;
  again.controller.freeHouses.claimed(DOOR, "Theo");
  again.controller.freeHouses.claimed({ x: 80, y: 64, z: 0 }, "Theo");
  assert.deepEqual(scorers(again), ["Theo"], "only the other house is new");
  assert.equal(freeHousesOf(lastPlacesNote(again)).scored?.length, 2);
});

test("what the taker of my need delivered, all or part, pays my request to it", async () => {
  for (const given of [4, 2]) {
    const { world, ayla } = village("Theo");
    ayla.memory.areas.push(plotRow(61, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }));
    world.board.postNeed({ id: "n1", poster: "Ayla", items: [{ item: "spruce_log", count: 4 }], activity: "woodcutting", to: ["Theo"], bounds: { answerMs: MINUTE, startMs: MINUTE, quietMs: MINUTE } });
    world.board.whispered("n1", ["Theo"]);
    world.board.takeNeed("n1", "Theo");
    world.board.givenNeed("n1", "taker", "spruce_log", 0);
    world.board.givenNeed("n1", "taker", "spruce_log", given);
    if (given < 4) world.board.endNeed("n1", "failed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ayla.paid, [["Theo", ["spruce_log"]]], `${given} of 4 given`);
  }
});

test("a take of what a member stored scores it once each window, and each take pays my request", () => {
  const { world, ayla, members: [theo] } = village("Theo");
  theo!.controller.tellMembers(bread(1));
  ayla.controller.gifts.took(bread(1));
  assert.deepEqual(ayla.gifted, [["Theo", "stored the bread you took from the warehouse"]]);
  ayla.controller.gifts.took(bread(1));
  assert.deepEqual(scorers(ayla), ["Theo"], "twice in the window scores once");
  assert.deepEqual(ayla.paid, [["Theo", ["bread"]]], "what a member stored and I took pays my request to them");
  theo!.controller.tellMembers(bread(1));
  world.time += 60 * MINUTE - 1;
  ayla.controller.gifts.took(bread(1));
  assert.deepEqual(scorers(ayla), ["Theo"], "the window still holds");
  theo!.controller.tellMembers(bread(1));
  world.time += 1;
  ayla.controller.gifts.took(bread(1));
  assert.deepEqual(scorers(ayla), ["Theo", "Theo"]);
});

test("two stores before a read are both counted, a later card takes none away, and the tally holds no more than was stored", () => {
  const { world, ayla, members: [theo] } = village("Theo");
  theo!.controller.tellMembers(bread(1));
  theo!.controller.tellMembers(bread(1));
  // A card that says nothing of a store replaces the card, not the tally.
  theo!.controller.tellMembers();
  for (let take = 0; take < 3; take += 1) {
    ayla.controller.gifts.took(bread(1));
    world.time += 60 * MINUTE;
  }
  assert.deepEqual(scorers(ayla), ["Theo", "Theo"]);
});

test("a take spread over two storers scores each; an item nobody stored, and the bot's own stores, score nothing", () => {
  const { ayla, members: [theo, mo] } = village("Theo", "Mo");
  ayla.memory.areas.push(plotRow(61, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }));
  theo!.controller.tellMembers(bread(1));
  mo!.controller.tellMembers(bread(1));
  ayla.controller.tellMembers([{ item: "oak_log", count: 4 }]);
  ayla.controller.gifts.took([{ item: "oak_log", count: 4 }, { item: "cobblestone", count: 4 }]);
  assert.deepEqual(ayla.gifted, []);
  ayla.controller.gifts.took(bread(2));
  assert.deepEqual(scorers(ayla), ["Theo", "Mo"]);
});

const NEAR_THEO = new Set(["theo"]);
const nothingAwaited = () => 0;

test("a care is a gift of its carer once, also when its items reach the bag in two pick-ups, and pays my request", () => {
  const { world, ayla } = village("Theo");
  const care = world.board.care;
  care.sending("Theo", "Ayla", "bread", 2)(2);
  assert.deepEqual(care.receive("Ayla", bread(1), NEAR_THEO, nothingAwaited), bread(1));
  assert.deepEqual(care.receive("Ayla", bread(1), NEAR_THEO, nothingAwaited), bread(1));
  assert.deepEqual(ayla.gifted, [["Theo", "gave you bread, which you lacked"]]);
  assert.deepEqual(ayla.paid, [["Theo", ["bread"]]]);
  care.sending("Theo", "Ayla", "bread", 1)(1);
  care.receive("Ayla", bread(1), NEAR_THEO, nothingAwaited);
  assert.deepEqual(scorers(ayla), ["Theo", "Theo"], "a second care is another gift");
});

test("nothing that is no care is scored: a give all a trade's, a carer not near, items a trade awaits", () => {
  const { world, ayla } = village("Theo");
  const care = world.board.care;
  care.sending("Theo", "Ayla", "bread", 2)(0);
  care.receive("Ayla", bread(2), NEAR_THEO, nothingAwaited);
  care.sending("Theo", "Ayla", "bread", 2)(2);
  care.receive("Ayla", bread(2), new Set(), nothingAwaited);
  care.receive("Ayla", bread(2), NEAR_THEO, () => 2);
  assert.deepEqual(ayla.gifted, []);
});

test("a member ticks while a care is on its way to it, and scores it in its own record", async () => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  const t = pair({ village: board });
  const journal: string[] = [];
  const memory = { areas: [], claims: [], home: homeAt(AYLA_DOOR), places: [], villagePlaces: null, villageWarehouseEnded: null, villageFree: { houses: [], ended: [] }, villageClaim: null, memorize: async () => true, rememberOwnOutcome: () => {} };
  createVillage({ villageBoard: board, persona: testPersona({ username: "Theo" }), runtime: t.theo.runtime, otherAgents: { names: () => ["Ayla"] }, journal: (event) => journal.push(event.kind), log: () => {} }, memory, t.theo.relations);
  const trades = t.theo.relations.trades;
  assert.equal(trades.busy(), false, "nothing is on its way: no tick");
  const settle = board.care.sending("Ayla", "Theo", "bread", 2);
  assert.equal(trades.busy(), true);
  await look(t.theo);
  t.theo.runtime.addItem("bread", 2);
  settle(2);
  const before = t.theo.relations.rating("Ayla");
  await look(t.theo);
  await t.theo.relations.trades.settled();
  assert.ok(t.theo.relations.rating("Ayla") > before, "the care raised its score of the carer");
  assert.deepEqual(t.theo.journal.flatMap((row) => (row.kind === "relation" && row.event === "scored" ? [[row.partner, row.scoreKind]] : [])), [["Ayla", "gift_received"]]);
  assert.equal(trades.busy(), false, "the care is all in");
});
