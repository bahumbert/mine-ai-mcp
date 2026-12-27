/** The zone pass (collaboration S1c, spec D4): a seen farm or pen belongs to the home it touches, and is never passed on. */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { plotBox } from "./plots.js";
import type { ProtectedRegion } from "./protected-regions.js";
import type { ZonePassResult } from "./zone-plots.js";
import { SELF, SEEN, AYLA, AYLA_HOME, NOTHING, VILLAGE, claim, sign, botIn, farmAt, field, pass, p, signOf, stored, storedBox, type Point } from "../test-support/zone-fixtures.js";

/** A sign this bot placed, with no claim: a loose sign home (spec D7), since its door search need not be loaded. */
const looseSign = (position: Point, front: string[]) => ({ ...sign(position, front), placedBy: SELF });

const DIRK = claim("Dirk", p(-21, 64, 0));
/** Near enough west of a home at x 0 for Dirk's plot to share a side with its small one. */
const DIRK_WEST = claim("Dirk", p(-15, 64, 0));
const FARM = p(17, 63, 0);
/** Beside FARM on its east side: plots touch in x and share 13 blocks of a side, and do not overlap. */
const SECOND_FARM = p(30, 63, 0);

/** The rows a store would hold after a pass's adds, each still seen. */
function asStored(rows: ZonePassResult["add"], first = 1): ProtectedRegion[] {
  return rows.map((row, index) => {
    const extra = { seen: true as const, label: row.label };
    return "kind" in row
      ? stored(first + index, row.owner, row.centre, extra, row.kind)
      : storedBox(first + index, row.owner, row.min, row.max, { ...extra, door: row.door! });
  });
}

/** The owner of the farm or pen row at `centre`, or none. */
const ownerAt = (rows: ZonePassResult["add"], centre: Point) => rows.find((row) => "centre" in row && row.centre.x === centre.x && row.centre.z === centre.z)?.owner;

test("a farm touching only the home of another signer belongs to the signed home it touches, not the chain's first signer", () => {
  const result = pass(botIn(farmAt(FARM)), { claims: [DIRK, AYLA], signs: [signOf(DIRK), signOf(AYLA)] });
  assert.equal(ownerAt(result.add, FARM), "Ayla");
  assert.deepEqual(result.add.filter((row) => "kind" in row && row.kind === "farm"), [field("farm", "Ayla", FARM)]);
});

/** Dirk's home lies north of Ayla's and sorts first by place, so the chain's first signer is Dirk; Bo's home lies east of Ayla's. */
const DIRK_NORTH = claim("Dirk", p(0, 64, -21));
const BO = claim("Bo", p(21, 64, 0));
const FARM_BY_BO = p(38, 63, 0);

test("a farm touching only Bo's home gets Bo, not the chain's first signer by place, Dirk", () => {
  const result = pass(botIn(farmAt(FARM_BY_BO), new Vec3(30, 64, -30)), { claims: [DIRK_NORTH, AYLA, BO], signs: [signOf(DIRK_NORTH), signOf(AYLA), signOf(BO)] });
  assert.equal(ownerAt(result.add, FARM_BY_BO), "Bo");
});

test("a second farm touching only the first gets the first farm's owner, Ayla", () => {
  const cells = { ...farmAt(FARM), ...farmAt(SECOND_FARM) };
  const result = pass(botIn(cells), { claims: [DIRK, AYLA], signs: [signOf(DIRK), signOf(AYLA)] });
  assert.equal(ownerAt(result.add, SECOND_FARM), "Ayla");
});

test("a stored seen farm under another signer is dropped and added again under the signed home it touches", () => {
  const seenFarm = stored(2, "Dirk", FARM, { ...SEEN, label: "farm" }, "farm");
  const result = pass(botIn(farmAt(FARM)), { regions: [seenFarm], claims: [DIRK, AYLA], signs: [signOf(DIRK), signOf(AYLA)] });
  assert.deepEqual(result.drop, [2]);
  assert.equal(ownerAt(result.add, FARM), "Ayla");
});

test("a loose sign home beside a farm gives the farm no owner: the farm stays the signed home's, and a second pass adds and drops nothing", () => {
  const loose = [looseSign(p(-21, 64, 0), ["Dirk", "", "", ""])];
  const bot = botIn(farmAt(FARM));
  const input = { claims: [AYLA], signs: [signOf(AYLA), ...loose] };
  const first = pass(bot, input);
  assert.deepEqual(first.add, [AYLA_HOME, field("farm", "Ayla", FARM)]);
  assert.deepEqual(pass(bot, { ...input, regions: asStored(first.add) }), { add: [], drop: [], village: [] }, "second pass");
});

test("a stored seen farm touching only a loose sign home is dropped and not given the loose home's signer", () => {
  const loose = looseSign(p(21, 64, 0), ["Dirk", "", "", ""]);
  const LOOSE_FARM = p(38, 63, 0);
  const seenFarm = stored(2, "Dirk", LOOSE_FARM, { ...SEEN, label: "farm" }, "farm");
  const result = pass(botIn(farmAt(LOOSE_FARM)), { regions: [seenFarm], claims: [AYLA], signs: [signOf(AYLA), loose] });
  assert.deepEqual(result.drop, [2]);
  assert.equal(ownerAt(result.add, LOOSE_FARM), undefined, "a loose home gives no owner: no row is added for the farm");
});

// A member's small home is held as its 9 x 9 row, which meets land as its normal home will (small-homes D7): the pass sees
// the farms beside it as the brain's writes place them, and gives the home no second row.
test("a farm beside a member's small home is seen as its normal home's is, and the held home gets no second row", () => {
  const door = p(0, 64, 0);
  const held = { ...stored(1, "Ayla", door, VILLAGE), ...plotBox("home", door, true) };
  for (const x of [11, 14, 17]) {
    const water = p(x, 63, 0);
    const input = { regions: [held], claims: [AYLA], signs: [signOf(AYLA)] };
    const result = pass(botIn(farmAt(water)), input);
    assert.deepEqual(result, { ...NOTHING, add: [field("farm", "Ayla", water, VILLAGE)] }, `water ${x} east`);
    const seenFarm = { ...asStored(result.add, 2)[0]!, ...VILLAGE };
    assert.deepEqual(pass(botIn(farmAt(water)), { ...input, regions: [held, seenFarm] }), NOTHING, `water ${x} east: the row stays on the next pass`);
  }
  const water = p(19, 63, 0);
  assert.deepEqual(pass(botIn(farmAt(water)), { regions: [held], claims: [AYLA], signs: [signOf(AYLA)] }), NOTHING, "two blocks off the normal home's plot");
});

test("a farm beside the bot's own small home is seen as beside its normal one", () => {
  const door = p(0, 64, 0);
  const water = p(17, 63, 0);
  const seenBy = (own: ProtectedRegion) => pass(botIn(farmAt(water)), { regions: [own], claims: [DIRK_WEST], signs: [signOf(DIRK_WEST)] }).add.filter((row) => "kind" in row && row.kind === "farm");
  const normal = stored(1, SELF, door);
  assert.deepEqual(seenBy(normal), [field("farm", "Dirk", water, VILLAGE)]);
  const small = { ...normal, ...plotBox("home", door, true) };
  assert.deepEqual(seenBy(small), seenBy(normal));
  const seenFarm = stored(2, "Dirk", water, { ...VILLAGE, seen: true }, "farm");
  assert.deepEqual(pass(botIn(farmAt(water)), { regions: [small, seenFarm], claims: [DIRK_WEST], signs: [signOf(DIRK_WEST)] }).drop, [], "the row stays on the next pass");
});

test("the same rows from two feet give the same owner for a farm touching two signed homes equally", () => {
  const BO = claim("Bo", p(34, 64, 0));
  const input = { claims: [AYLA, BO], signs: [signOf(AYLA), signOf(BO)] };
  const cells = farmAt(FARM);
  // Both feet are within the 48-block reach of both homes (34 blocks each), on either side of the farm's z axis.
  const fromNorth = pass(botIn(cells, new Vec3(17, 64, -30)), input);
  const fromSouth = pass(botIn(cells, new Vec3(17, 64, 30)), input);
  assert.equal(ownerAt(fromSouth.add, FARM), ownerAt(fromNorth.add, FARM), "the owner does not depend on the feet");
  assert.equal(ownerAt(fromNorth.add, FARM), "Ayla", "ties go by place: the west home");
});
