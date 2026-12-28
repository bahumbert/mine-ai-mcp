/**
 * The zone pass where a house square meets a farm or pen (village run Z5): a square read off a sign is a guess about
 * land, so it hides no farm or pen the world shows, and no farm or pen hides a house.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ZonePassInput, ZonePassResult } from "./zone-plots.js";
import {
  AYLA, AYLA_HOME, DIMENSION, NOTHING, SEEN, SELF, VILLAGE, asStored, botIn, box, claim, doors, farmAt, field, freeSign, home, house, p, pass, ringAt, sign,
  signOf, stored,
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
  // The pen shares no side with Ayla's home: the chain reaches it through the free house alone.
  const late = { ...doors(SOUTH), ...ringAt(p(9, 64, 21), 13, 25) };
  assert.deepEqual(passTwice(late, { claims: [AYLA], signs: [signOf(AYLA), freeSign(SOUTH)] }),
    [AYLA_HOME, house("Ayla", SOUTH), field("pen", "Ayla", SOUTH_PEN)]);
  // The pen touches Ayla's home and is nearer to it than the free house: it is chained first.
  const early = { ...doors(p(21, 64, 12)), ...ringAt(p(16, 64, -2), 20, 2) };
  assert.deepEqual(passTwice(early, { claims: [AYLA], signs: [signOf(AYLA), freeSign(p(21, 64, 12))] }),
    [AYLA_HOME, field("pen", "Ayla", p(18, 64, 0)), house("Ayla", p(21, 64, 12))]);
});

test("a pen found after the house square over it was stored is added all the same", () => {
  const seen = stored(5, "Ayla", DOOR, { ...SEEN, label: "home" });
  const result = pass(botIn(ringAt(p(1, 64, 6), 5, 10)), { regions: [seen], claims: [AYLA], signs: [signOf(AYLA)] });
  assert.deepEqual(result.add, [field("pen", "Ayla", p(3, 64, 8))]);
});

test("a pen that touches no signed home takes the signer whose square it lies under, not the chain's", () => {
  const bo = claim("Bo", p(21, 64, 0));
  const added = passTwice(ringAt(p(26, 64, 6), 30, 10), { claims: [AYLA, bo], signs: [signOf(AYLA), signOf(bo)] });
  assert.deepEqual(added, [AYLA_HOME, home("Bo", p(21, 64, 0)), field("pen", "Bo", p(28, 64, 8))]);
});

// Task review: a stored farm took its owner through an overlap that the same farm, written again, did not have.
test("a farm beside a released pen keeps its row from pass to pass", () => {
  const ayla = claim("Ayla", p(-19, 64, -9));
  const cy = claim("Cy", p(10, 64, 19));
  const cells = { ...doors(p(-19, 64, -9), p(10, 64, 19)), ...farmAt(p(1, 63, 12)), ...ringAt(p(-14, 64, 4), -4, 15) };
  const regions = [
    stored(1, "Ayla", p(-19, 64, -9), { ...SEEN, label: "home" }),
    stored(3, "Cy", p(10, 64, 19), { ...SEEN, label: "home" }),
    stored(8, "Cy", p(1, 63, 12), { ...SEEN, label: "farm" }, "farm"),
  ];
  const released = [{ dimension: DIMENSION, kind: "pen" as const, centre: p(-9, 64, 9), owner: "Ayla" }];
  assert.deepEqual(pass(botIn(cells), { claims: [ayla, cy], signs: [signOf(ayla), signOf(cy)], released, regions }), NOTHING);
});

// Task review: the chains that judge the rows hold the loose sign homes, those that write them do not.
test("a pen beside a sign-only home keeps its row from pass to pass", () => {
  const ayla = claim("Ayla", p(-15, 64, 15));
  const bo = claim("Bo", p(-8, 64, -19));
  const cells = { ...doors(p(-15, 64, 15), p(-8, 64, -19)), ...ringAt(p(-16, 64, -24), -11, -16) };
  const loose = { ...sign(p(-21, 64, -1), ["Dee", "", "", ""]), placedBy: SELF };
  passTwice(cells, { claims: [ayla, bo], signs: [signOf(ayla), signOf(bo), loose] });
});

test("the bot's own home keeps a found pen out; a home it was told does not", () => {
  const cells = ringAt(p(1, 64, 6), 5, 10);
  const claimed = claim("Ayla", p(-21, 64, 0));
  const input = (row: ReturnType<typeof stored>) => ({ regions: [row], claims: [claimed], signs: [signOf(claimed)] });
  assert.deepEqual(fields(pass(botIn(cells), input(stored(1, SELF, DOOR))).add), [], "own home");
  assert.deepEqual(fields(passTwice(cells, input(stored(1, "Bo", DOOR, VILLAGE)))), [field("pen", "Ayla", p(3, 64, 8), VILLAGE)]);
});

test("a house under whose square a stored pen lies gets its full square, unless the pen is the bot's own", () => {
  const cells = ringAt(p(1, 64, 6), 5, 10);
  const pen = (owner: string, extra: object) => stored(5, owner, p(3, 64, 8), { label: "pen", ...extra }, "pen");
  const added = (row: ReturnType<typeof stored>) => pass(botIn(cells), { regions: [row], claims: [AYLA], signs: [signOf(AYLA)] }).add;
  assert.deepEqual(added(pen("Ayla", SEEN)), [AYLA_HOME], "seen pen, not asked again");
  assert.deepEqual(added(pen("Bo", VILLAGE)), [{ ...AYLA_HOME, ...VILLAGE }], "told pen");
  // The bot's own pen takes columns from z 1: her box is cut short of it, not laid over it (review 2026-12-28 B1).
  assert.deepEqual(added(pen(SELF, {})), [box("Ayla", AYLA.min, p(AYLA.max.x, AYLA.max.y, 0), DOOR)], "own pen");
});

test("a free house is stored beside a told pen it shares columns with", () => {
  const pen = stored(5, "Ayla", SOUTH_PEN, VILLAGE, "pen");
  const cells = { ...doors(SOUTH), ...ringAt(p(9, 64, 21), 13, 25) };
  const { add } = pass(botIn(cells), { regions: [pen], claims: [AYLA], signs: [signOf(AYLA), freeSign(SOUTH)] });
  assert.deepEqual(add, [{ ...AYLA_HOME, ...VILLAGE }, house("Ayla", SOUTH, VILLAGE)]);
});
