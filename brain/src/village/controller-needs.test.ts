// The village controller's side of a need (collaboration S2b): the journal lines of its own needs, how each of the two
// bots is told one ended, and the reasons kept.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { newWork } from "../agent/work.ts";
import { errandOver } from "./errand.ts";
import { AYLA_DOOR, DIRK_DOOR, MINUTE, needOf, plotRow, villager, World } from "./village-fixtures.test.ts";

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
