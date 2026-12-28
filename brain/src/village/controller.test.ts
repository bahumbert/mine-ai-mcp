// Tests of the village controller (collaboration S1-S3): the goal facts, the card a bot tells and when, the rows written
// from it, and its side of the needs and notes. What a chat is shown and answers is move-talk.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { stepSchema } from "../actions.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { newWork } from "../agent/work.ts";
import type { CaringKind } from "../caring-finders.ts";
import type { WeightedNeed } from "../caring.ts";
import { memoryNote, recall } from "../memory.ts";
import type { Preferences } from "../persona.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import type { LandCard } from "./card.ts";
import { readClaimFacts } from "./claim-facts.ts";
import { createHelpHost, errandOver } from "./errand.ts";
import type { NeedDraft, NeedEnd } from "./need.ts";
import { claimOffered } from "./offer.ts";
import { AYLA_DOOR, DIM, DIRK_DOOR, friends, homeAt, journaled, MINUTE, plotRow, proposed, talk, villager, World, type Villager } from "./village-fixtures.test.ts";

test("the goal facts: offered to the best friend, pending for each role, hidden while the partner is offline", async () => {
  const { world, ayla, dirk } = friends();
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Dirk" } });
  const { seen } = proposed(world, ayla, dirk);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot()), undefined, "an offer already made to the friend is no longer hinted");
  await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover" } });
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { pending: { partner: "Dirk", role: "host" } });
  assert.equal(dirk.controller.opportunityFacts({ ...dirk.snapshot(), players: [] }), undefined);
});

const TASTES: Preferences = { loves: ["woodcutting"], likes: ["farming"], dislikes: ["mining"], hates: ["hunting"] };
const TOM_DOOR: Position = { x: 200, y: 64, z: 0 };
type Name = "Ayla" | "Dirk" | "Tom";
const DOORS: Record<Name, Position> = { Ayla: AYLA_DOOR, Dirk: DIRK_DOOR, Tom: TOM_DOOR };
const LISTS: Record<Name, Preferences> = {
  Ayla: TASTES, Dirk: { loves: ["farming"], likes: [], dislikes: [], hates: [] }, Tom: { loves: [], likes: ["mining"], dislikes: ["woodcutting"], hates: [] },
};

test("the card a bot tells carries its persona's four lists, a persona with none tells a card with no tastes, and a bot alone in its brain is given no village fact for its goals", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  villager(world, "Tom", { door: TOM_DOOR });
  ayla.controller.told(["Dirk"]);
  dirk.controller.told(["Ayla"]);
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.tastes, TASTES);
  assert.equal(world.board.cardOf("Tom", "Ayla"), null, "a bot not told gets no card");
  const bare = world.board.cardOf("Ayla", "Dirk");
  assert.notEqual(bare, null);
  assert.equal("tastes" in bare!, false, "Dirk's persona has no lists, so its card has no tastes key");
  const lone = villager(new World(["Ayla"]), "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  await lone.controller.startRun(lone.snapshot());
  assert.equal(lone.controller.opportunityFacts(lone.snapshot()), undefined, "no village fact in its goal prompt");
});

for (const order of [["Ayla", "Dirk", "Tom"], ["Tom", "Dirk", "Ayla"]] as const) {
  test(`three bots started one after another (${order.join(", ")}): no card before a start, then each knows the other two's tastes, told once each`, async () => {
    const world = new World(["Ayla", "Dirk", "Tom"]);
    const tells: string[] = [];
    const tell = world.board.tell.bind(world.board);
    world.board.tell = (from, to, card) => { tells.push(`${from} to ${to}`); tell(from, to, card); };
    for (const name of order) {
      const bot = villager(world, name, { door: DOORS[name], tastes: LISTS[name] });
      assert.equal(world.board.cardOf(order[0], name), null, `${name} told nothing before its start`);
      await bot.controller.startRun(bot.snapshot());
    }
    for (const reader of order) for (const owner of order) {
      if (reader === owner) continue;
      assert.deepEqual(world.board.cardOf(reader, owner)?.tastes, LISTS[owner], `${reader} knows ${owner}'s tastes`);
    }
    assert.deepEqual(tells.toSorted(), ["Ayla to Dirk", "Ayla to Tom", "Dirk to Ayla", "Dirk to Tom", "Tom to Ayla", "Tom to Dirk"]);
  });
}

test("a bot that joins the board is told the card of a bot that has started, not of one still starting", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  await ayla.controller.startRun(ayla.snapshot());
  const tom = villager(world, "Tom", { door: TOM_DOOR, tastes: LISTS.Tom });
  const starting = tom.controller.startRun(tom.snapshot()); // still writing what it was told
  villager(world, "Dirk", { door: DIRK_DOOR });
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.tastes, TASTES);
  assert.equal(world.board.cardOf("Dirk", "Tom"), null, "Tom tells its card when its own start is over");
  await starting;
  assert.deepEqual(world.board.cardOf("Dirk", "Tom")?.tastes, LISTS.Tom);
});

test("a bot that leaves the board and joins again is told the cards again, as they are now", async () => {
  const { world, ayla, dirk } = friends();
  await ayla.controller.startRun(ayla.snapshot());
  await dirk.controller.startRun(dirk.snapshot());
  world.board.leave("Dirk");
  const farm = { x: 0, y: 64, z: 17 };
  ayla.memory.areas.push(plotRow(100, "farm", farm, "Ayla"));
  villager(world, "Dirk", { door: DIRK_DOOR });
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.plots, [{ kind: "farm", centre: farm, owner: "Ayla" }]);
});

// A warehouse the builder built (its note, as the bot that built it keeps it) is written on the host's land, kept there in the
// host's note and passed on in the host's card: the host is not the builder (collaboration S3 Task 3).
test("three bots, the host not the builder: the builder's warehouse is written on the host's land, kept in its note, and told on in its card", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const warehouse = { x: 0, y: 64, z: 17 };
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  dirk.memory.villagePlaces = { builder: "Dirk", door: warehouse, ...plotBox("warehouse", warehouse), facing: "south", ready: true, template: "store", stock: [{ item: "oak_planks", count: 3 }], source: "built" };
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  // Dirk is a member of the host's land: its house stands there, beside the warehouse, so the warehouse touches a village row.
  const house = plotRow(70, "home", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(house);
  ayla.memory.areas.push(house);
  const tom = villager(world, "Tom", { door: TOM_DOOR });
  await dirk.controller.startRun(dirk.snapshot());
  await ayla.controller.startRun(ayla.snapshot());
  await tom.controller.startRun(tom.snapshot());
  const rows = ayla.memory.areas.filter((area) => area.village === true && area.plot?.kind === "warehouse");
  assert.equal(rows.length, 1, "the host writes one warehouse row on its land");
  assert.equal(rows[0]?.owner, "Dirk", "the row is the builder's");
  assert.equal(ayla.memory.villagePlaces?.builder, "Dirk", "the host keeps the builder's warehouse in its note");
  assert.equal(ayla.memory.villagePlaces?.source, "told", "a warehouse the builder told itself is kept as told, not relayed");
  assert.equal(ayla.memory.villagePlaces?.template, "store", "the host keeps the template of the builder's note");
  assert.deepEqual(ayla.memory.villagePlaces?.stock, [{ item: "oak_planks", count: 3 }], "the host keeps the stock of the builder's note");
  const passed = world.board.cardOf("Tom", "Ayla")?.warehouse;
  assert.ok(passed !== undefined && "builder" in passed && passed.builder === "Dirk", "the host's card passes the warehouse on to Tom");
  assert.ok(passed !== undefined && "template" in passed && passed.template === "store", "the template is passed on too");
  assert.deepEqual(passed !== undefined && "stock" in passed ? passed.stock : null, [{ item: "oak_planks", count: 3 }], "and the stock");
});

test("a warehouse told again at the next start makes no store request", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const warehouse = { x: 0, y: 64, z: 17 };
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  dirk.memory.villagePlaces = { builder: "Dirk", door: warehouse, ...plotBox("warehouse", warehouse), facing: "south", ready: true, source: "built" };
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  const house = plotRow(70, "home", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(house);
  ayla.memory.areas.push(house);
  const requests = () => ayla.runtime.submitted.filter((entry) => entry.tool === "protect_region" || entry.tool === "unprotect_region").length;
  await dirk.controller.startRun(dirk.snapshot());
  await ayla.controller.startRun(ayla.snapshot());
  assert.equal(ayla.memory.areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse is written at the first start");
  const before = requests();
  await ayla.controller.startRun(ayla.snapshot());
  assert.equal(requests(), before, "told again, the same warehouse is neither released nor written again");
  assert.equal(ayla.memory.areas.filter((area) => area.plot?.kind === "warehouse").length, 1);
});

test("a house's door under a warehouse of its own owner is no house: the card tells the home's door", async () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  // Dirk's village home (21, 0) and its warehouse (17, 17). Its claims name the warehouse's door first, then the home's.
  const home = plotRow(70, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true });
  const warehouse = plotRow(71, "warehouse", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(home, warehouse);
  ayla.memory.areas.push(home, warehouse);
  const claim = (door: Position) => ({ owner: "Dirk", kind: "structure" as const, pending: false, dimension: DIM, min: { x: door.x - 1, y: 64, z: door.z - 1 }, max: { x: door.x + 1, y: 67, z: door.z + 1 }, sign: { x: door.x - 1, y: 65, z: door.z }, lines: [], door });
  ayla.memory.claims.push(claim({ x: 17, y: 64, z: 17 }), claim({ x: 21, y: 64, z: 0 }));
  await ayla.controller.startRun(ayla.snapshot());
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.houses, [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 } }], "the warehouse's door is no house of Dirk's");
});

test("a village warehouse row of the bot's dimension with no card is noted from its centre: its door, its owner as builder, relayed", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const tom = villager(world, "Tom", { door: TOM_DOOR });
  const centre = { x: 0, y: 64, z: 17 };
  const elsewhere = { x: 500, y: 64, z: 17 };
  tom.memory.areas.push({ ...plotRow(59, "warehouse", elsewhere, "Ayla", { village: true }), dimension: "the_nether" });
  tom.memory.areas.push({ regionId: 60, label: "Dirk's warehouse", owner: "Dirk", ...plotBox("warehouse", centre), plot: { kind: "warehouse", centre }, landId: 60, village: true });
  await tom.controller.startRun(tom.snapshot());
  assert.deepEqual(tom.memory.villagePlaces?.door, centre, "the note takes the door from the row's centre");
  assert.equal(tom.memory.villagePlaces?.builder, "Dirk");
  assert.equal(tom.memory.villagePlaces?.source, "relayed");
});

test("three bots on one land: each member's house is told the card once, when it first stands there", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const bots = (["Ayla", "Dirk", "Tom"] as const).map((name) => villager(world, name, { door: DOORS[name], tastes: LISTS[name] }));
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot()); // the baseline: no member yet, nothing told
  let region = 300;
  for (const bot of bots) for (const other of bots) {
    if (other === bot) continue;
    bot.memory.areas.push(plotRow(region++, "home", DOORS[other.name as Name], other.name, { village: true }));
  }
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
  const pairs = bots.flatMap((reader) => bots.filter((owner) => owner !== reader).map((owner) => ({ reader, owner })));
  for (const { reader, owner } of pairs) assert.deepEqual(world.board.cardOf(reader.name, owner.name)?.tastes, LISTS[owner.name as Name], `${reader.name} knows ${owner.name}'s tastes`);
  const first = pairs.map(({ reader, owner }) => world.board.cardOf(reader.name, owner.name));
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
  pairs.forEach(({ reader, owner }, index) => assert.equal(world.board.cardOf(reader.name, owner.name), first[index], `${reader.name}'s card of ${owner.name} is not told again`));
});

/** A need of `poster` for 4 spruce logs, asked of `to`, with the bounds of the relation settings' defaults. */
const needOf = (poster: string, to: readonly string[]): NeedDraft => ({
  id: "need-1", poster, items: [{ item: "spruce_log", count: 4 }], activity: "woodcutting", to, bounds: { answerMs: 2 * MINUTE, startMs: 10 * MINUTE, quietMs: 15 * MINUTE },
});

test("a need's posted, taken and over lines reach the poster's journal, not the taker's; its end is told to both by id, and null before it ends or for a need that did not end", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  world.board.postNeed(needOf("Ayla", ["Dirk"]));
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  assert.equal(ayla.controller.endedWhy("need-1"), null, "not ended yet");
  world.board.endNeed("need-1", "cancelled");
  assert.deepEqual(ayla.needs.map((event) => event.event), ["need", "need_taken", "need_over"]);
  assert.deepEqual(dirk.needs, [], "the taker's journal has no need line");
  assert.equal(ayla.controller.endedWhy("need-1"), "cancelled");
  assert.equal(dirk.controller.endedWhy("need-1"), "cancelled");
  assert.equal(ayla.controller.endedWhy("need-2"), null);
});

test("a poster that leaves gets its need_over once and is told no end, and the taker is told lapsed and keeps the reason", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  world.board.postNeed(needOf("Ayla", ["Dirk"]));
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  world.board.leave("Ayla");
  assert.deepEqual(ayla.needs.filter((event) => event.event === "need_over").map((event) => event.why), ["lapsed"]);
  assert.equal(ayla.controller.endedWhy("need-1"), null, "the leaver is not told its need ended");
  assert.equal(dirk.controller.endedWhy("need-1"), "lapsed");
});

test("a need whose helper holds the goods and takes no step is over for both: the asker reads why, and the helper's errand ends with it", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true })); // still a partner of Ayla
  ayla.controller.saw(ayla.snapshot()); // and in the game, as her last status lists him
  world.board.postNeed(needOf("Ayla", ["Dirk"]));
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  world.board.progressNeed("need-1", 4, true);
  world.time += 30 * MINUTE + 1;
  world.board.lapse();
  assert.equal(ayla.told.at(-1), `"Dirk" took no step for 30 min to hand you what they held for you: that ask is over, 4 spruce_log still missing. Get them yourself.`);
  assert.equal(world.board.endedLately("Ayla", "woodcutting", MINUTE), true, "no offer of that work meanwhile, so no ask again is named");
  assert.equal(dirk.told.length, 0, "the helper reads it from its errand");
  const items = needOf("Ayla", ["Dirk"]).items;
  const ends: [string, string][] = [];
  const work = newWork({ text: "fetch for Ayla", requester: null, purpose: "woodcutting", needErrand: { needId: "need-1", poster: "Ayla", items } });
  assert.equal(errandOver(dirk.controller, undefined, work, (outcome, detail) => ends.push([outcome, detail])), true);
  // Said whether or not the helper still carries anything: it may have died with the goods.
  assert.deepEqual(ends, [["failed", `the ask of "Ayla" is over: you took no step of it for 30 min; anything you still carry for it is yours`]]);
  assert.equal(world.board.openNeed("Ayla", "woodcutting"), null, "the asker's next fetch of that work runs");
});

// No prompt carries the ask_help form: the end names it, and only where the offer is not held back.
for (const { given, uncounted, missing } of [{ given: 1, uncounted: 0, missing: 3 }, { given: 1, uncounted: 2, missing: 1 }]) {
  test(`a need ended stalled with ${given} of 4 given and ${uncounted} maybe in the asker's chest: ${missing} are told as missing, with an ask again the step schema takes`, () => {
    const world = new World(["Ayla", "Dirk"]);
    const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
    villager(world, "Dirk", { door: DIRK_DOOR });
    ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true })); // still a partner of Ayla
    ayla.controller.saw(ayla.snapshot()); // and in the game
    world.board.postNeed(needOf("Ayla", ["Dirk"]));
    world.board.whispered("need-1", ["Dirk"]);
    world.board.takeNeed("need-1", "Dirk");
    world.board.progressNeed("need-1", 4, true);
    world.board.givenNeed("need-1", "taker", "spruce_log", given);
    if (uncounted > 0) world.board.unsureNeed(world.board.needOf("need-1")!, { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" }, "spruce_log", uncounted);
    world.time += 30 * MINUTE + 1;
    world.board.lapse();
    const told = ayla.told.find((line) => line.includes("took no step"))!;
    const form = `{"skill":"ask_help","items":[{"item":"spruce_log","count":${missing}}],"say":"<your words>"}`;
    assert.equal(told, `"Dirk" took no step for 30 min to hand you what they held for you: that ask is over, ${missing} spruce_log still missing. Get them yourself, or ask again with ${form}.`);
    assert.equal(stepSchema.safeParse(JSON.parse(form)).success, true);
    assert.equal(world.board.endedLately("Ayla", "woodcutting", MINUTE), false, "the offer of that work is not held back");
  });
}

// The part never counted may lie in the asker's chest; only with nothing else owed is the need no failure of the offer.
// The deposit's answer can come after the need ended (the asker stopped asking while the helper was at the chest).
for (const { uncounted, late, undone } of [
  { uncounted: 4, late: false, undone: false }, { uncounted: 2, late: false, undone: true },
  { uncounted: 4, late: true, undone: false }, { uncounted: 2, late: true, undone: true },
]) {
  test(`${uncounted} of 4 in a deposit nobody counted, known ${late ? "after" : "before"} the need ends: its journal line is written, the asker is told once where they may lie, ${undone ? "and the next offer is held back for the rest" : "and no offer is held back"}`, () => {
    const world = new World(["Ayla", "Dirk"]);
    const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
    villager(world, "Dirk", { door: DIRK_DOOR });
    ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true })); // still a partner of Ayla
    ayla.controller.saw(ayla.snapshot()); // and in the game
    world.board.postNeed(needOf("Ayla", ["Dirk"]));
    world.board.whispered("need-1", ["Dirk"]);
    world.board.takeNeed("need-1", "Dirk");
    const asked = world.board.needOf("need-1")!;
    if (late) world.board.endNeed("need-1", "cancelled");
    world.board.unsureNeed(asked, { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" }, "spruce_log", uncounted);
    if (!late) world.board.endNeed("need-1", "failed");
    assert.deepEqual(ayla.needs.filter((line) => line.event === "need_uncounted").map((line) => [line.by, line.items]), [["Dirk", [{ item: "spruce_log", count: uncounted }]]]);
    assert.deepEqual(ayla.told, [`"Dirk" may have put ${uncounted} spruce_log in your chest at 2 64 2: that deposit was not counted, so nobody has seen whether they are there.`]);
    assert.equal(world.board.endedLately("Ayla", "woodcutting", MINUTE), undone);
  });
}

test("the reasons of ended needs are kept for the last 64, so a long run does not keep one for every need", () => {
  const world = new World(["Ayla", "Dirk"]);
  villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  for (let i = 1; i <= 65; i += 1) {
    const id = `need-${i}`;
    world.board.postNeed({ ...needOf("Ayla", ["Dirk"]), id });
    world.board.whispered(id, ["Dirk"]);
    world.board.takeNeed(id, "Dirk");
    world.board.endNeed(id, "cancelled");
  }
  assert.deepEqual([1, 2, 65].map((i) => dirk.controller.endedWhy(`need-${i}`)), [null, "cancelled", "cancelled"]);
});

/** Ayla, a member of Dirk's village who was told Dirk's card: Dirk loves cutting wood. */
function coveringPair(rates: Record<string, number> = {}) {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, tastes: TASTES });
  ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true }));
  dirk.controller.told(["Ayla"]);
  return { world, ayla, dirk };
}

/** Ayla's need of 4 spruce logs as Dirk took it. */
function takenByDirk(world: World, id = "need-1"): void {
  world.board.postNeed({ ...needOf("Ayla", ["Dirk"]), id });
  world.board.whispered(id, ["Dirk"]);
  world.board.takeNeed(id, "Dirk");
}

const helpNotes = (bot: Villager) => bot.notes.filter((note) => note.kind === "help");
const coveredBy = (bot: Villager) => [...bot.controller.coveredWork(bot.snapshot())];

test("a full delivery notes the taker for the work, once per change, and the note holds after a restart (spec S2b D6)", () => {
  const { world, ayla, dirk } = coveringPair();
  takenByDirk(world);
  world.board.givenNeed("need-1", "taker", "spruce_log", 2);
  assert.deepEqual([helpNotes(ayla), coveredBy(ayla)], [[], []], "a part is not covered");
  world.board.givenNeed("need-1", "taker", "spruce_log", 4);
  assert.deepEqual(helpNotes(ayla), [{ kind: "help", covered: { woodcutting: "Dirk" } }]);
  assert.deepEqual(coveredBy(ayla), ["woodcutting"]);
  takenByDirk(world, "need-2");
  world.board.givenNeed("need-2", "poster", "spruce_log", 4);
  assert.equal(helpNotes(ayla).length, 1, "the same taker again changes nothing");
  assert.deepEqual(helpNotes(dirk), [], "the taker notes nothing");

  const after = coveringPair();
  after.ayla.controller.load(null, recall([memoryNote(helpNotes(ayla)[0]!).context], { places: 8, lately: 5, farms: 4, times: 3 }));
  assert.deepEqual(coveredBy(after.ayla), ["woodcutting"]);
  after.ayla.controller.load(null);
  assert.deepEqual(coveredBy(after.ayla), [], "a start with no note covers nothing");
});

test("a full delivery by another member replaces the taker the note named", () => {
  const { world, ayla } = coveringPair();
  ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Tom" } });
  takenByDirk(world);
  world.board.givenNeed("need-1", "taker", "spruce_log", 4);
  assert.deepEqual(helpNotes(ayla).at(-1), { kind: "help", covered: { woodcutting: "Dirk" } });
});

/** Ayla's need as Dirk took it, then ended for `why`. */
const takenThenEnded = (why: NeedEnd) => (world: World) => { takenByDirk(world); world.board.endNeed("need-1", why); };

for (const [name, end, kept] of [
  ["lapsed with nothing given", takenThenEnded("lapsed"), false],
  ["declined", takenThenEnded("declined"), false],
  ["given up", takenThenEnded("failed"), false],
  ["cancelled", takenThenEnded("cancelled"), false],
  ["lapsed after a part", (world: World) => { takenByDirk(world); world.board.givenNeed("need-1", "taker", "spruce_log", 1); world.board.endNeed("need-1", "lapsed"); }, true],
  // Failed with no whisper sent: nobody was asked.
  ["failed before any whisper", (world: World) => { world.board.postNeed(needOf("Ayla", ["Dirk"])); world.board.whispered("need-1", []); }, true],
] as const) {
  test(`a need of the covered work that ends ${name} ${kept ? "keeps" : "removes"} the note's entry, the other work's stays`, () => {
    const { world, ayla } = coveringPair();
    ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Dirk", mining: "Dirk" } });
    end(world);
    assert.notEqual(ayla.controller.endedWhy("need-1"), null, "the need ended");
    const covered = kept ? { woodcutting: "Dirk", mining: "Dirk" } : { mining: "Dirk" };
    assert.deepEqual(helpNotes(ayla).at(-1), { kind: "help", covered });
    assert.equal(helpNotes(ayla).length, kept ? 1 : 2, "saved only when it changes");
  });
}

test("covered work is drawn again while its taker is out of the game or disliked, and left out again when back", () => {
  const rates: Record<string, number> = {};
  const { ayla } = coveringPair(rates);
  ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Dirk" } });
  assert.deepEqual([...ayla.controller.coveredWork({ ...ayla.snapshot(), players: [] })], []);
  rates.Dirk = -30;
  assert.deepEqual(coveredBy(ayla), []);
  rates.Dirk = 0;
  assert.deepEqual(coveredBy(ayla), ["woodcutting"]);
});

test("the haul note is saved and comes back after a restart; none: null", () => {
  const { ayla } = coveringPair();
  assert.equal(ayla.controller.haulNote(), null);
  const haul = { kind: "haul" as const, oldDoor: AYLA_DOOR, carried: [{ item: "bread", count: 3 }], released: { doors: [], centres: [] } };
  ayla.controller.saveHaul(haul);
  assert.deepEqual([ayla.notes.at(-1), ayla.controller.haulNote()], [haul, haul]);
  ayla.controller.load(null, { help: null, haul });
  assert.deepEqual(ayla.controller.haulNote(), haul);
  ayla.controller.load(null);
  assert.equal(ayla.controller.haulNote(), null);
});

/** A shown caring need of `kind`, as the goal pick passes it on. */
const shownNeed = (kind: CaringKind): WeightedNeed => ({ kind, urgency: 0.5, text: kind, basic: true, weighted: 1, shown: true });
const AXE = [{ name: "stone_axe", count: 1, families: ["axe"] }];
const FOOD_TOLD = [{ kind: "food", families: ["food"] }];

/** Ayla, whose land Dirk is a member of, and the cards she tells him. */
function tellingPair() {
  const world = new World(["Ayla", "Dirk"]);
  const tells: LandCard[] = [];
  const tell = world.board.tell.bind(world.board);
  world.board.tell = (from, to, card) => { if (from === "Ayla" && to === "Dirk") tells.push(card); tell(from, to, card); };
  const member = () => {
    const bot = villager(world, "Ayla", { door: AYLA_DOOR });
    bot.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true }));
    return bot;
  };
  const ayla = member();
  villager(world, "Dirk", { door: DIRK_DOOR });
  return { world, ayla, tells, member };
}

test("the caring needs are told to the members on the card when the set changes, once", () => {
  const { ayla, tells } = tellingPair();
  ayla.controller.needsChanged([shownNeed("tools")], []);
  assert.deepEqual(tells.map((card) => card.needs), [[{ kind: "tools", families: ["pickaxe", "axe"] }]]);
  ayla.controller.needsChanged([shownNeed("tools")], []);
  assert.equal(tells.length, 1, "the same set again tells nothing");
  ayla.controller.needsChanged([shownNeed("tools")], AXE);
  assert.deepEqual(tells.at(-1)?.needs, [{ kind: "tools", families: ["pickaxe"] }]);
  ayla.controller.needsChanged([], AXE);
  assert.equal(tells.length, 3, "the set emptied is a change");
  assert.equal("needs" in tells.at(-1)!, false, "no need left: the card has none");
});

test("a card told with a line, or after a store, carries the needs last told", () => {
  const { ayla, tells } = tellingPair();
  ayla.controller.needsChanged([shownNeed("food")], []);
  ayla.controller.told(["Dirk"]);
  ayla.controller.tellMembers([{ item: "bread", count: 2 }]);
  assert.deepEqual(tells.map((card) => card.needs), [FOOD_TOLD, FOOD_TOLD, FOOD_TOLD]);
});

test("after a restart the same needs are told again", async () => {
  const { world, ayla, tells, member } = tellingPair();
  ayla.controller.needsChanged([shownNeed("food")], []);
  world.board.leave("Ayla");
  const again = member();
  await again.controller.startRun(again.snapshot());
  assert.equal("needs" in tells.at(-1)!, false, "a new run holds no need before its first goal pick");
  again.controller.needsChanged([shownNeed("food")], []);
  assert.deepEqual(tells.at(-1)?.needs, FOOD_TOLD);
});

test("position gives the bot's last status position with its dimension, and null before any status", () => {
  const world = new World(["Ayla"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  assert.equal(ayla.controller.position(), null);
  ayla.controller.saw({ ...ayla.snapshot(), position: { x: 5, y: 70, z: -2 }, dimension: "minecraft:the_nether" });
  assert.deepEqual(ayla.controller.position(), { x: 5, y: 70, z: -2, dimension: "minecraft:the_nether" });
});

test("world age gives what the bot's last status read, for the board's clocks of the game", () => {
  const ayla = villager(new World(["Ayla"]), "Ayla", { door: AYLA_DOOR });
  assert.equal(ayla.controller.worldAge(), undefined);
  ayla.controller.saw({ ...ayla.snapshot(), clock: { phase: "day", minutesUntilChange: 5, worldAge: 4_321 } });
  assert.equal(ayla.controller.worldAge(), 4_321);
});

test("the help host of an agent reads the members, bands and told tastes as they are now, with its bounds; none without a board or relations", () => {
  const world = new World(["Ayla", "Dirk"]);
  const persona = testPersona();
  const memory = { areas: [] as ProtectedArea[] };
  const runtime = new FakeRuntime();
  const facts = new GameFacts(runtime, () => undefined);
  const relations = { rating: (name: string) => (name === "Dirk" ? -30 : 0) };
  const options = { persona, villageBoard: world.board };
  assert.equal(createHelpHost({ persona }, memory, relations, facts), undefined, "no board");
  assert.equal(createHelpHost(options, memory, null, facts), undefined, "relations off");
  const host = createHelpHost(options, memory, relations, facts)!;
  assert.deepEqual([host.self, host.board === world.board, host.facts === facts], [persona.username, true, true]);
  assert.deepEqual(host.members(), []);
  runtime.seedLand({ home: DIRK_DOOR, owner: "Dirk" });
  memory.areas = runtime.areas.map((area) => ({ ...area, village: true }));
  assert.deepEqual(host.members(), ["Dirk"], "a member written after the host was made");
  assert.deepEqual([host.bandOf("Dirk"), host.bandOf("Tom")], ["dislike", "neutral"]);
  assert.equal(host.tastesOf("Dirk"), undefined, "none told");
  const tastes: Preferences = { loves: ["woodcutting"], likes: [], dislikes: [], hates: [] };
  world.board.tell("Dirk", persona.username, { owner: "Dirk", dimension: DIM, door: DIRK_DOOR, temporary: false, houses: [], plots: [], tastes });
  assert.deepEqual(host.tastesOf("Dirk"), tastes);
  const { score, payBackMinutes, helpQuietMinutes } = persona.settings.relations;
  assert.deepEqual(host.bounds, { answerMs: score.requestAnswerMinutes * MINUTE, startMs: payBackMinutes * MINUTE, quietMs: helpQuietMinutes * MINUTE });
});

const THEO_DOOR: Position = { x: 21, y: 64, z: 0 };
const FREE_DOOR: Position = { x: 0, y: 64, z: 21 };
const BUILDER: Preferences = { loves: ["building"], likes: [], dislikes: [], hates: [] };

/** A free house `builder` built at {@link FREE_DOOR}, as told. */
const freeTold = (builder: string) => ({ builder, door: FREE_DOOR, facing: "south" as const, ...plotBox("home", FREE_DOOR), template: "medieval-small", materials: {} });

/** The village row of `owner`'s home at `door`, in `bot`'s memory and store. */
function holdsVillageHome(bot: Villager, regionId: number, owner: string, door: Position): void {
  const row = plotRow(regionId, "home", door, owner, { village: true });
  bot.memory.areas.push(row);
  bot.runtime.areas.push(row);
}

/**
 * Ayla, a member of Theo's village who likes building and rates Theo above Tom, her other friend; Tom has no home. `strangers`
 * are players in game who are no member (a free house is offered while one could take it, S3 D4).
 */
function inviting(o: { readonly tomRates?: Readonly<Record<string, number>>; readonly strangers?: readonly string[] } = {}) {
  const world = new World(["Ayla", "Theo", "Tom", ...(o.strangers ?? [])]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Theo: 90, Tom: 70 }, tastes: BUILDER });
  holdsVillageHome(ayla, 50, "Theo", THEO_DOOR);
  villager(world, "Theo", { door: THEO_DOOR, rates: { Ayla: 90 } });
  const tom = villager(world, "Tom", { rates: o.tomRates ?? { Ayla: 70 } });
  return { world, ayla, tom };
}

test("a member that likes building is offered to build a free house, with the count standing, while two players who are no member are in game; one that knows a free house is offered to invite a friend who is no member", () => {
  const { ayla } = inviting({ strangers: ["Nia"] });
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { warehouse: true, buildFree: { standing: 0 } });
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { warehouse: true, buildFree: { standing: 1 }, invite: { partner: "Tom" } }, "Theo, rated higher, is a member");
});

test("a member is offered no free house to build while only members are in game", () => {
  const world = new World(["Ayla", "Theo"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Theo: 90 }, tastes: BUILDER });
  holdsVillageHome(ayla, 50, "Theo", THEO_DOOR);
  villager(world, "Theo", { door: THEO_DOOR, rates: { Ayla: 90 } });
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot())?.buildFree, undefined, "no player who is no member could take a house");
});

test("the free house offer ends, and the invitation stays, at the next status once a second player who is no member leaves the game", () => {
  const { ayla } = inviting({ strangers: ["Nia"] });
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  const snapshot = ayla.snapshot();
  assert.deepEqual(ayla.controller.opportunityFacts(snapshot)?.buildFree, { standing: 1 });
  const left = { ...snapshot, players: snapshot.players.filter((player) => player.username !== "Nia") };
  assert.deepEqual(ayla.controller.opportunityFacts(left), { warehouse: true, invite: { partner: "Tom" } }, "one player who is no member, one house standing: not offered again, the invitation stays");
});

test("a village of three is offered a free house to build and an invitation, as a smaller one", () => {
  const { ayla } = inviting({ strangers: ["Nia"] });
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  holdsVillageHome(ayla, 51, "Dirk", { x: -21, y: 64, z: 0 });
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { warehouse: true, buildFree: { standing: 1 }, invite: { partner: "Tom" } });
  assert.equal(ayla.controller.talk.chatInput("Tom", ayla.snapshot())?.proposable, true);
});

test("a member whose home has no claim sign yet invites nobody", () => {
  const world = new World(["Ayla", "Theo", "Tom"]);
  const signed = homeAt(AYLA_DOOR);
  const { claim: _claim, ...house } = signed.house!;
  const ayla = villager(world, "Ayla", { home: { ...signed, house }, rates: { Tom: 70 } });
  holdsVillageHome(ayla, 50, "Theo", THEO_DOOR);
  villager(world, "Tom", { rates: { Ayla: 70 } });
  ayla.controller.freeHouses.built(freeTold("Theo"), DIM);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot())?.invite, undefined);
});

test("a member with a real house on the land is hinted no claim", () => {
  const { ayla } = inviting();
  ayla.controller.freeHouses.built(freeTold("Theo"), DIM);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot())?.claim, undefined);
});

test("a friend with a village of its own is not invited", () => {
  const { ayla, tom } = inviting();
  holdsVillageHome(tom, 60, "Dirk", { x: 200, y: 64, z: 0 });
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot())?.invite, undefined);
});

test("a member that does not like building is offered none to build; one with no home of its own may claim", () => {
  const world = new World(["Ayla", "Theo", "Tom"]);
  const ayla = villager(world, "Ayla", { rates: { Tom: 70 } });
  holdsVillageHome(ayla, 50, "Theo", THEO_DOOR);
  villager(world, "Tom", { rates: { Ayla: 70 } });
  ayla.controller.freeHouses.built(freeTold("Theo"), DIM);
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { claim: FREE_DOOR });
});

test("the invitation: the friend moves, the lines name the free house, and once it accepts it is offered the claim", async () => {
  const { world, ayla, tom } = inviting();
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  const inviterFacts = ayla.controller.talk.chatInput("Tom", ayla.snapshot());
  assert.equal(inviterFacts?.proposable, true);
  assert.doesNotMatch(inviterFacts!.facts, /free house of theirs/u, "Tom's card tells no free house");
  const said = ayla.controller.talk.speaking(talk({ action: "propose" }), "Tom", undefined, ayla.snapshot());
  ayla.controller.told(["Tom"]);
  assert.equal(said.whisper, true);
  assert.equal(world.board.offerBetween("Ayla", "Tom")?.mover, "partner");
  assert.deepEqual(journaled(ayla), ["invited"]);
  const seen = tom.controller.talk.chatInput("Ayla", tom.snapshot());
  assert.equal(seen?.mover, "me");
  assert.match(seen!.facts, /A free house of theirs stands there\./u);
  await tom.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, tom.snapshot());
  await tom.controller.atStatus(tom.snapshot());
  assert.deepEqual([tom.note().pending?.role, tom.note().pending?.partner, ayla.note().pending?.role], ["mover", "Ayla", "host"]);
  assert.deepEqual(tom.memory.villageFree.houses.map((house) => house.door), [FREE_DOOR]);
  assert.deepEqual(tom.controller.opportunityFacts(tom.snapshot()), { pending: { partner: "Ayla", role: "mover" }, claim: FREE_DOOR });
  const facts = await readClaimFacts({ memory: { ...tom.memory, building: { unfinished: null } }, self: "Tom", dimension: DIM, pendingMover: true, query: async () => [], world: tom.runtime, log: () => undefined });
  assert.deepEqual(claimOffered(facts), [FREE_DOOR]);
});

test("a member's invitation that names itself as the mover is not sent, and it is told the friend moves", () => {
  const { world, ayla } = inviting();
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  assert.deepEqual(ayla.controller.talk.speaking(talk({ action: "propose", mover: "me" }), "Tom", undefined, ayla.snapshot()), { say: "", whisper: false });
  assert.equal(world.board.offerBetween("Ayla", "Tom"), null);
  assert.deepEqual(ayla.told, ["You are in a village and do not move: propose that Tom moves beside your land."]);
});

test("an invitation to a friend whose best friend is another is not made, and it is told why", () => {
  const { world, ayla } = inviting({ tomRates: { Theo: 80, Ayla: 70 } });
  ayla.controller.freeHouses.built(freeTold("Ayla"), DIM);
  ayla.controller.talk.speaking(talk({ action: "propose" }), "Tom", undefined, ayla.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Tom"), null);
  assert.deepEqual(ayla.told, ["Tom does not count you as its closest friend, so it cannot move beside you."]);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot())?.invite, undefined, "not hinted again for a while");
});
