/**
 * The zone pass where a house square meets a farm or pen (village run Z5): a square read off a sign is a guess about
 * land, so it hides no farm or pen the world shows, and no farm or pen hides a house.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ZonePassInput, ZonePassResult } from "./zone-plots.js";
import {
  AYLA, AYLA_HOME, NOTHING, SEEN, SELF, VILLAGE, asStored, botIn, box, claim, farmAt, field, freeSign, house, p, pass, ringAt, signOf, stored,
} from "../test-support/zone-fixtures.js";
import { Z5 } from "../test-support/zone-z5.js";

/** The pass, then a second one over the rows the first wrote: it must ask for nothing and drop nothing. */
function passTwice(cells: Parameters<typeof botIn>[0], input: Partial<ZonePassInput>, feet?: Vec3): ZonePassResult["add"] {
  const { add } = pass(botIn(cells, feet), input);
  assert.deepEqual(pass(botIn(cells, feet), { ...input, regions: [...(input.regions ?? []), ...asStored(add, 100)] }), NOTHING, "the next pass");
  return add;
}

const fields = (add: ZonePassResult["add"]) => add.filter((row) => "kind" in row && row.kind !== "home");

test("village run Z5: the pen beside a free house is stored with its farms, under the owner of the home it touches", () => {
  const add = passTwice(Z5.cells, { claims: Z5.claims, signs: Z5.claims.map(signOf) }, Z5.feet);
  const { AYLA_PEN, FARM_EAST, FARM_NORTH, NEWCOMER } = Z5;
  assert.deepEqual(
    fields(add).sort((a, b) => ("centre" in a && "centre" in b ? a.centre.x - b.centre.x : 0)),
    [field("farm", "Ayla", FARM_NORTH), field("pen", "Ayla", AYLA_PEN), field("farm", "Ayla", FARM_EAST)],
  );
  assert.deepEqual(add.filter((row) => row.owner === "newcomer"), [box("newcomer", NEWCOMER.min, NEWCOMER.max, NEWCOMER.door!)]);
});

/** A house alone at x 0: its 21 x 21 square runs from -10 to 10 on x and z. */
const DOOR = p(0, 64, 0);

test("a farm or pen whose plot only overlaps the one house beside it is stored under that house's signer", () => {
  const pen = p(3, 64, 8);
  assert.deepEqual(passTwice(ringAt(p(1, 64, 6), 5, 10), { claims: [AYLA], signs: [signOf(AYLA)] }), [AYLA_HOME, field("pen", "Ayla", pen)]);
  const water = p(9, 63, 0);
  assert.deepEqual(passTwice(farmAt(water), { claims: [AYLA], signs: [signOf(AYLA)] }), [AYLA_HOME, field("farm", "Ayla", water)]);
});

/** Ayla's signed home at x 0 and a free house 21 south of its door, their squares touching. */
const SOUTH = p(0, 64, 21);
const SOUTH_PEN = p(11, 64, 23);

test("a free house and a pen under its square are both stored, whichever the chain reaches first", () => {
  const doorsAt = (x: number, z: number) => ({
    [`${x},64,${z}`]: { name: "oak_door", properties: { facing: "north", half: "lower", open: false, hinge: "left", powered: false } },
    [`${x},65,${z}`]: { name: "oak_door", properties: { facing: "north", half: "upper", open: false, hinge: "left", powered: false } },
  });
  // The pen shares no side with Ayla's home: the chain reaches it through the free house alone.
  const late = { ...doorsAt(0, 21), ...ringAt(p(9, 64, 21), 13, 25) };
  assert.deepEqual(passTwice(late, { claims: [AYLA], signs: [signOf(AYLA), freeSign(SOUTH)] }),
    [AYLA_HOME, house("Ayla", SOUTH), field("pen", "Ayla", SOUTH_PEN)]);
  // The pen touches Ayla's home and is nearer to it than the free house: it is chained first.
  const early = { ...doorsAt(21, 12), ...ringAt(p(16, 64, -2), 20, 2) };
  assert.deepEqual(passTwice(early, { claims: [AYLA], signs: [signOf(AYLA), freeSign(p(21, 64, 12))] }),
    [AYLA_HOME, field("pen", "Ayla", p(18, 64, 0)), house("Ayla", p(21, 64, 12))]);
});

test("a plot the bot was told or holds still keeps a found pen out, though it is a house", () => {
  const cells = ringAt(p(1, 64, 6), 5, 10);
  const claimed = claim("Ayla", p(-21, 64, 0));
  for (const [name, row] of [["own home", stored(1, SELF, DOOR)], ["told home", stored(1, "Bo", DOOR, VILLAGE)]] as const) {
    assert.deepEqual(fields(pass(botIn(cells), { regions: [row], claims: [claimed], signs: [signOf(claimed)] }).add), [], name);
  }
});

test("a pen stored already is not asked again, and the house whose plot it is under gets the claim's box", () => {
  const seen = stored(5, "Ayla", p(3, 64, 8), { ...SEEN, label: "pen" }, "pen");
  assert.deepEqual(pass(botIn(ringAt(p(1, 64, 6), 5, 10)), { regions: [seen], claims: [AYLA], signs: [signOf(AYLA)] }).add,
    [box("Ayla", AYLA.min, AYLA.max, DOOR)]);
});
