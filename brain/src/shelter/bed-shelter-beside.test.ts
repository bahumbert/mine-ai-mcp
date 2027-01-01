// The bed search of the patches beside the bot's own, when its own patch holds no pocket.
import assert from "node:assert/strict";
import test from "node:test";
import { closeCellAround, detailOf, failure, intercept, type Rig, rig, run, slabFloors } from "./bed-shelter-fixtures.test.ts";

// Bed pockets fit only on the named strips of whole floor, three columns long, in the patches beside the bot's own.
const EAST = (x: number, z: number) => z === 0 && x >= 9 && x <= 11;
const WEST = (x: number, z: number) => EAST(-x, z);
const SOUTH = (x: number, z: number) => EAST(z, x);
const NORTH = (x: number, z: number) => EAST(-z, x);
const FAR_WEST = (x: number, z: number) => z === 0 && x >= -13 && x <= -11;
const FOUR_SIDES = (x: number, z: number) => EAST(x, z) || WEST(x, z) || SOUTH(x, z) || NORTH(x, z);
const PLAIN = "no room for a bed beside a hole here: dug a plain shelter; ";

/** The walks asked before the first dig: the tries for a pocket spot. */
const walksBeforeDig = (r: Rig) => r.order().slice(0, r.order().indexOf("dig")).filter((step) => step === "navigate").length;

for (const [name, strips, x, z] of [
  ["east", EAST, 8, 0],
  ["west", WEST, -8, 0],
  ["south", SOUTH, 0, 8],
  ["north", NORTH, 0, -8],
  ["east, nearer than one farther west", (x: number, z: number) => EAST(x, z) || FAR_WEST(x, z), 8, 0],
  ["east on a wide floor, the near edge", (x: number, z: number) => x >= 8 && x <= 19 && z >= -6 && z <= 6, 7, 0],
] as const) {
  test(`no pocket here, one ${name}: walks there and sleeps`, async () => {
    const r = rig(); r.answerSleep();
    slabFloors(r, strips);
    const result = await run(r.context);
    assert.equal(result.status, "done", detailOf(result));
    const walk = r.calls("navigate")[0]!;
    assert.deepEqual([walk.x, walk.z], [x, z]);
    assert.equal(r.calls("sleep").length, 1);
    assert.match(detailOf(result), /^slept in my bed /u);
  });
}

test("a pocket here: one wide blocksIn read, no patch beside searched", async () => {
  const r = rig(); r.answerSleep();
  const blocksIn = r.runtime.blocksIn.bind(r.runtime);
  let searches = 0;
  r.runtime.blocksIn = async (min, max) => { if (max.x - min.x > 2) searches += 1; return blocksIn(min, max); };
  await run(r.context);
  assert.equal(searches, 1);
});

test("in a closed cell, no pocket here but one east: the cell is held, no walk out", async () => {
  const r = rig(); r.answerSleep();
  slabFloors(r, EAST);
  closeCellAround(r, { x: 0, y: 64, z: 0 });
  let checks = 0;
  const result = await run({ ...r.context, dayCame: async () => ++checks > 12 }, () => false);
  assert.ok(detailOf(result).includes("used the closed cell I stood in"), detailOf(result));
  assert.deepEqual(r.calls("navigate"), []);
});

test("pockets beside, none reachable: 3 walks, then the plain shelter, done", async () => {
  const r = rig();
  slabFloors(r, FOUR_SIDES);
  r.runtime.failures.navigate = "[NO_PATH] no route";
  const result = await run({ ...r.context, onHole: () => { delete r.runtime.failures.navigate; r.night.over = true; } });
  assert.equal(walksBeforeDig(r), 3);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).startsWith(PLAIN), detailOf(result));
});

test("the plain shelter is dug where the failed walks left the bot", async () => {
  const r = rig();
  slabFloors(r, FOUR_SIDES);
  let walks = 0;
  intercept(r, (tool) => {
    if (tool !== "navigate" || walks === 3) return null;
    walks += 1;
    r.moveTo(0.5, 64, 4.5);
    return failure("[NO_PATH] no route");
  });
  await run({ ...r.context, onHole: () => { r.night.over = true; } });
  assert.deepEqual(r.digs()[0], { x: 0, y: 63, z: 4 });
});

test("a walk to a spot beside cancelled under the bot by a reflex: the plain shelter, no more tries", async () => {
  const r = rig();
  slabFloors(r, FOUR_SIDES);
  let tries = 0;
  intercept(r, (tool) => {
    // A walk before the first dig is a try for a pocket spot.
    if (tool !== "navigate" || r.digs().length > 0 || ++tries > 1) return null;
    return { status: "cancelled", error: "a reflex took the body", code: null, preempted: false };
  });
  const result = await run({ ...r.context, onHole: () => { r.night.over = true; } });
  assert.ok(detailOf(result).startsWith(PLAIN), detailOf(result));
  assert.equal(tries, 1, "the cut walk was the one try");
});

for (const [name, ends, status] of [["a stop", "stop", "stopped"], ["the day", "day", "done"]] as const) {
  test(`${name} during a walk to a spot beside: ${status}, no dig`, async () => {
    const r = rig();
    slabFloors(r, FOUR_SIDES);
    intercept(r, (tool) => {
      if (tool !== "navigate") return null;
      if (ends === "stop") r.controller.abort(); else r.night.over = true;
      return failure("the walk ended");
    });
    const result = await run(r.context);
    assert.equal(result.status, status, detailOf(result));
    assert.deepEqual([r.digs(), r.calls("sleep")], [[], []]);
  });
}
