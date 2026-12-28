/** The zone pass on stored seen rows (collaboration S1c, spec D5, D7): which stay, drop, are written again or change village. */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ProtectedRegion, ReleasedSeen } from "./protected-regions.js";
import type { StoredClaim, StoredSign } from "../bot-data/sign-claims.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import type { ZonePassInput, ZonePassResult } from "./zone-plots.js";
import {
  AYLA, AYLA_HOME, DIMENSION, NOTHING, SELF, VILLAGE, asStored, box, botIn, claim, doors, farmAt, field, freeSign, home, house, p, pass,
  ringAt, seen, seenBox, seenHouse, sign, signOf, stored, storedBox, type Point,
} from "../test-support/zone-fixtures.js";

/** The store's rows after a pass's drops, village flags and adds: what the next pass reads. */
function applied(regions: readonly ProtectedRegion[], { add, drop, village }: ZonePassResult): ProtectedRegion[] {
  const left = regions.filter((region) => !drop.includes(region.regionId)).map((region) => {
    const change = village.find(({ regionId }) => regionId === region.regionId);
    if (change === undefined) return region;
    const { village: _old, ...row } = region;
    return change.village ? { ...row, ...VILLAGE } : row;
  });
  return [...left, ...asStored(add, 100)];
}

/** A farm and a pen, each beside Ayla's home plot: the cells, and the three rows a pass stored for them. */
const FARM = p(17, 63, 0);
const PEN = p(-18, 64, 0);
const PEN_RING = ringAt(p(-20, 64, -2), -16, 2);
const LAND = { ...farmAt(FARM), ...PEN_RING };
const aylaLand = () => [seen(1, "Ayla", p(0, 64, 0)), seen(2, "Ayla", FARM, "farm"), seen(3, "Ayla", PEN, "pen")];
/** Ayla's claim and its sign. */
const AYLA_SIGNS = { claims: [AYLA], signs: [signOf(AYLA)] };

/** A bot whose server sent these chunks only. */
const botWithChunks = (loadedColumns: readonly [number, number][], cells: Record<string, FakeCell> = {}) =>
  createFakeBot({ position: new Vec3(0, 64, -20), groundY: 0, cells, loadedColumns }).bot;
/** The chunks around Ayla's home and around x 32..47, none of x 16..31. */
const WITHOUT_X1: [number, number][] = [[-1, -1], [-1, 0], [0, -1], [0, 0], [2, -1], [2, 0]];

test("a seen farm is dropped once no tilled soil is left on its rows, a seen pen once no fence is", () => {
  const soil: FakeCell = { name: "farmland", properties: { moisture: 0 } };
  const noSoil = { ...PEN_RING, "17,63,0": "water" };
  const cases: [string, Record<string, FakeCell>, number[]][] = [
    ["all there", LAND, []],
    ["water removed, soil left", { ...LAND, "17,63,0": "dirt" }, []],
    ["soil removed", noSoil, [2]],
    ["soil in a corner of its box, a row up", { ...noSoil, "23,64,6": soil }, []],
    ["soil two rows up", { ...noSoil, "17,65,0": soil }, [2]],
    ["soil two rows down", { ...noSoil, "17,61,0": soil }, [2]],
    ["soil one block outside", { ...noSoil, "24,63,0": soil }, [2]],
    ["gate and fences removed", farmAt(FARM), [3]],
    ["a wall left in a corner of its box, a row down", { ...farmAt(FARM), "-25,63,7": "cobblestone_wall" }, []],
    ["a fence one block outside", { ...farmAt(FARM), "-26,64,0": "oak_fence" }, [3]],
  ];
  for (const [name, cells, drop] of cases) assert.deepEqual(pass(botIn(cells), { ...AYLA_SIGNS, regions: aylaLand() }), { ...NOTHING, drop }, name);
});

test("a seen home stays while a sign naming its owner stands beside its door, door and claim gone", () => {
  const at = (x: number, y: number, z: number, first = "Ayla") => sign(p(x, y, z), [first, "", "", ""]);
  const cases: [string, StoredSign, boolean][] = [
    ["east of the door", at(1, 64, 0), true],
    ["a corner, two up", at(1, 66, 1), true],
    ["the other corner", at(-1, 64, -1), true],
    ["her name in another case, with spaces", at(1, 64, 0, " ayla "), true],
    ["two east", at(2, 64, 0), false],
    ["two west", at(-2, 64, 0), false],
    ["two south", at(0, 64, 2), false],
    ["two north", at(0, 64, -2), false],
    ["three up", at(0, 67, 0), false],
    ["one down", at(0, 63, 0), false],
    ["another name", at(1, 64, 0, "Tom"), false],
    ["no name", at(1, 64, 0, ""), false],
  ];
  for (const [name, standing, kept] of cases) {
    const result = pass(botIn(), { regions: [seen(1, "Ayla", p(0, 64, 0))], signs: [standing] });
    assert.deepEqual(result, { ...NOTHING, drop: kept ? [] : [1] }, name);
  }
});

test("a seen home whose sign now claims another door is dropped, and that door's home added", () => {
  const moved = { ...claim("Ayla", p(2, 64, 0)), sign: p(1, 64, 0) };
  const input = { claims: [moved], signs: [signOf(moved)] };
  const regions = [seen(1, "Ayla", p(0, 64, 0))];
  const result = pass(botIn(), { ...input, regions });
  assert.deepEqual(result, { ...NOTHING, drop: [1], add: [home("Ayla", p(2, 64, 0))] });
  assert.deepEqual(pass(botIn(), { ...input, regions: applied(regions, result) }), NOTHING, "the next pass");
});

test("a sign read with a new first line before its claim is computed again moves nothing", () => {
  const regions = [seen(1, "Ayla", p(0, 64, 0))];
  for (const first of ["Tom", ""]) {
    const signs = [sign(AYLA.sign, [first, "keep out", "", ""])];
    assert.deepEqual(pass(botIn(doors(p(0, 64, 0))), { regions, claims: [AYLA], signs }), NOTHING, `now "${first}"`);
  }
});

test("an owner's sign forgotten: their home, farm and pen are dropped, with no claim left or another home signed", () => {
  const tom = claim("Tom", p(200, 64, 0));
  const cases: [string, Partial<ZonePassInput>, object[]][] = [
    ["no claim left", {}, []],
    ["Tom's home signed", { claims: [tom], signs: [signOf(tom)] }, [home("Tom", p(200, 64, 0))]],
  ];
  for (const [name, input, add] of cases) {
    const result = pass(botIn(LAND), { ...input, regions: aylaLand() });
    assert.deepEqual(result, { ...NOTHING, drop: [1, 2, 3], add }, name);
    assert.deepEqual(pass(botIn(LAND), { ...input, regions: applied(aylaLand(), result) }), NOTHING, `${name}: the next pass`);
  }
});

test("a sign renamed: the home, farm and pen are dropped and added under the new name in the same pass, once", () => {
  const bo = claim("Bo", p(0, 64, 0));
  const input = { claims: [bo], signs: [signOf(bo)] };
  const bot = botIn(LAND);
  const result = pass(bot, { ...input, regions: aylaLand() });
  const add = [home("Bo", p(0, 64, 0)), field("farm", "Bo", FARM), field("pen", "Bo", PEN)];
  assert.deepEqual(result, { ...NOTHING, drop: [1, 2, 3], add });
  assert.deepEqual(pass(bot, { ...input, regions: applied(aylaLand(), result) }), NOTHING, "the next pass");
});

test("a row is kept while any chunk of its box is unloaded: a home with no sign, a farm no signed home reaches", () => {
  const cases: [ProtectedRegion, [number, number][]][] = [
    [seen(1, "Ayla", p(0, 64, 0)), [[-1, -1], [-1, 0], [0, -1], [0, 0]]],
    [seen(1, "Ayla", FARM, "farm"), [[0, -1], [0, 0], [1, -1], [1, 0]]],
  ];
  for (const [row, box] of cases) {
    const after = (chunks: [number, number][]) => pass(botWithChunks(chunks, farmAt(FARM)), { regions: [row] });
    assert.deepEqual(after(box), { ...NOTHING, drop: [1] }, row.label);
    for (const missing of box) assert.deepEqual(after(box.filter((chunk) => chunk !== missing)), NOTHING, `${row.label} without ${missing}`);
  }
});

test("a seen box over the bot's own row is dropped with a chunk of it unloaded (review 2026-12-28 B1)", () => {
  const door = p(30, 64, 0);
  const regions = [stored(1, SELF, p(0, 64, 0)), storedBox(2, "Ayla", p(6, 55, -9), p(33, 73, 9), { seen: true, door })];
  assert.deepEqual(pass(botWithChunks(WITHOUT_X1), { regions }).drop, [2]);
});

test("an unloaded door never drops: the free house and the farm linked only to it stay", () => {
  const regions = [seenHouse(1, "Ayla", p(21, 64, 0)), seen(2, "Ayla", p(38, 63, 0), "farm")];
  const signs = [signOf(AYLA), freeSign(p(21, 64, 0))];
  const result = pass(botWithChunks(WITHOUT_X1, farmAt(p(38, 63, 0))), { regions, claims: [AYLA], signs });
  assert.deepEqual(result, { ...NOTHING, add: [AYLA_HOME] });
});

test("a seen free house stays while a free-house sign stands beside its door, and goes with it", () => {
  const regions = [seenHouse(1, "Ayla", p(21, 64, 0))];
  const claimed = claim("Ayla", p(21, 64, 0));
  const kept = pass(botIn(), { regions, claims: [AYLA], signs: [signOf(AYLA), freeSign(p(21, 64, 0))] });
  assert.deepEqual(kept, { ...NOTHING, add: [AYLA_HOME] }, "the door gone, the sign standing");
  assert.deepEqual(pass(botIn(), { ...AYLA_SIGNS, regions }), { ...NOTHING, drop: [1], add: [AYLA_HOME] }, "the sign gone");
  const named = pass(botIn(), { regions, claims: [AYLA, claimed], signs: [signOf(AYLA), signOf(claimed)] });
  assert.deepEqual(named, { ...NOTHING, drop: [1], add: [AYLA_HOME, home("Ayla", p(21, 64, 0))] }, "a name written on it");
});

test("line 1 emptied: the home becomes a free house and its farm goes to a current signer", () => {
  const bo = claim("Bo", p(-21, 64, 0));
  const regions = [seen(1, "Ayla", p(0, 64, 0)), seen(2, "Ayla", FARM, "farm")];
  const cells = { ...doors(p(0, 64, 0)), ...farmAt(FARM) };
  const result = pass(botIn(cells), { regions, claims: [bo], signs: [signOf(bo), freeSign(p(0, 64, 0))] });
  assert.deepEqual(result, { ...NOTHING, drop: [1, 2], add: [home("Bo", p(-21, 64, 0)), house("Bo", p(0, 64, 0)), field("farm", "Bo", FARM)] });
});

test("a seen free house of an owner who signs no home of its chain any more goes to a current signer", () => {
  const regions = [seenHouse(1, "Tom", p(21, 64, 0))];
  const result = pass(botIn(), { regions, claims: [AYLA], signs: [signOf(AYLA), freeSign(p(21, 64, 0))] });
  assert.deepEqual(result, { ...NOTHING, drop: [1], add: [AYLA_HOME, house("Ayla", p(21, 64, 0))] });
});

test("two members, the other's sign gone and only the own home left: the farm is dropped, not added again", () => {
  const own = stored(1, SELF, p(0, 64, 0));
  const result = pass(botIn(farmAt(FARM)), { regions: [own, seen(2, "Ayla", FARM, "farm")] });
  assert.deepEqual(result, { ...NOTHING, drop: [2] });
});

test("a handed-over village row is dropped and added again, with no flag change for the dropped row", () => {
  const bo = claim("Bo", p(0, 64, 0));
  const result = pass(botIn(farmAt(FARM)), { regions: [seen(1, "Ayla", FARM, "farm", VILLAGE)], claims: [bo], signs: [signOf(bo)] });
  assert.deepEqual(result, { ...NOTHING, drop: [1], add: [home("Bo", p(0, 64, 0)), field("farm", "Bo", FARM)] });
});

test("a farm whose owner left is added under the current signer from its row, with no world read, unless that one released it", () => {
  const bo = claim("Bo", p(21, 64, 0));
  const water = p(38, 63, 0);
  const input = { regions: [seen(1, "Ayla", p(0, 64, 0)), seen(2, "Ayla", water, "farm")], claims: [bo], signs: [signOf(bo)] };
  const released = (owner: string): ReleasedSeen[] => [{ dimension: DIMENSION, kind: "farm", centre: water, owner }];
  const farm = [field("farm", "Bo", water)];
  const cases: [string, ReturnType<typeof botIn>, ReleasedSeen[], object[]][] = [
    ["the farm past reading", botIn(farmAt(water), new Vec3(0, 64, -61)), [], farm],
    ["no water left to find it by", botIn({ ...farmAt(water), "38,63,0": "dirt" }), [], farm],
    ["released by Tom", botIn(farmAt(water)), released("Tom"), farm],
    ["released by Bo", botIn(farmAt(water)), released("Bo"), []],
  ];
  for (const [name, bot, records, added] of cases) {
    const result = pass(bot, { ...input, released: records });
    assert.deepEqual(result, { ...NOTHING, drop: [1, 2], add: [home("Bo", p(21, 64, 0)), ...added] }, name);
  }
});

test("a released farm or house, plot or plain box, still links the chain from its record, with no world read", () => {
  const farAway = botIn(ringAt(p(29, 64, -2), 33, 2), new Vec3(100, 64, 0));
  const unloadedDoor = botWithChunks(WITHOUT_X1, farmAt(p(38, 63, 0)));
  const pen = seen(2, "Ayla", p(31, 64, 0), "pen");
  const farm = seen(2, "Ayla", p(38, 63, 0), "farm");
  const record = (extra: Partial<ReleasedSeen>): ReleasedSeen[] =>
    [{ dimension: DIMENSION, kind: "home", centre: p(21, 64, 0), owner: "Ayla", ...extra }];
  const cases: [string, ReturnType<typeof botIn>, ProtectedRegion, ReleasedSeen[], number[]][] = [
    ["no record", farAway, pen, [], [2]],
    ["a farm", farAway, pen, record({ kind: "farm", centre: FARM }), []],
    ["a house, its door's chunk unloaded", unloadedDoor, farm, record({}), []],
    ["a plain box", unloadedDoor, farm, record({ kind: null }), []],
    ["another dimension", unloadedDoor, farm, record({ dimension: "the_nether" }), [2]],
  ];
  for (const [name, bot, row, released, drop] of cases) {
    assert.deepEqual(pass(bot, { ...AYLA_SIGNS, regions: [row], released }), { ...NOTHING, drop, add: [AYLA_HOME] }, name);
  }
});

test("the village flag of the seen plots and boxes a chain keeps follows it: on with an own home or a told row, else off", () => {
  const beside = p(-21, 64, 0);
  const own = stored(1, SELF, beside);
  const flags = (village: boolean, ...regionIds: number[]) => regionIds.map((regionId) => ({ regionId, village }));
  const land = [seen(7, "Ayla", p(0, 64, 0)), seen(8, "Ayla", FARM, "farm")];
  const bo = seenBox(3, "Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0));
  const cases: [string, ProtectedRegion[], StoredClaim[], Record<string, FakeCell>, Partial<ZonePassResult>][] = [
    ["neither left, and the new pen gets none", [seen(1, "Ayla", p(0, 64, 0), "home", VILLAGE), seen(2, "Ayla", FARM, "farm", VILLAGE)],
      [AYLA], LAND, { add: [field("pen", "Ayla", PEN)], village: flags(false, 1, 2) }],
    ["an own home", [own, ...land], [AYLA], farmAt(FARM), { village: flags(true, 7, 8) }],
    ["a told village row", [stored(1, "Tom", beside, VILLAGE), ...land], [AYLA], farmAt(FARM), { village: flags(true, 7, 8) }],
    ["a seen box", [own, seen(2, "Ayla", p(0, 64, 0)), bo], [AYLA, claim("Bo", p(12, 64, 0))], {}, { village: flags(true, 2, 3) }],
  ];
  for (const [name, regions, claims, cells, expected] of cases) {
    const bot = botIn(cells);
    const input = { claims, signs: claims.map(signOf) };
    const result = pass(bot, { ...input, regions });
    assert.deepEqual(result, { ...NOTHING, ...expected }, name);
    assert.deepEqual(pass(bot, { ...input, regions: applied(regions, result) }), NOTHING, `${name}: the next pass`);
  }
});

/** Ayla's signed home plot and Bo's seen box beside it, stored for the claim on the door at x 12. */
const BO = claim("Bo", p(12, 64, 0));
const boxRows = () => [seen(1, "Ayla", p(0, 64, 0)), seenBox(2, "Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0))];
const withClaims = (...claims: StoredClaim[]) => ({ regions: boxRows(), claims, signs: claims.map(signOf) });

test("a seen box is replaced when its sign is renamed or claims another door or its room grows, not on a pending claim", () => {
  const moved = { ...claim("Bo", p(14, 64, 0)), sign: BO.sign };
  const grown = { ...BO, max: p(15, 68, 5) };
  const far = claim("Bo", p(40, 64, 0));
  const farGrown = { ...far, max: p(43, 68, 5) };
  const farRows = [seenBox(2, "Bo", far.min, far.max, p(40, 64, 0))];
  const cases: [string, ProtectedRegion[], StoredClaim[], object | null][] = [
    ["as it was stored", boxRows(), [AYLA, BO], null],
    ["renamed", boxRows(), [AYLA, claim("Tom", p(12, 64, 0))], box("Tom", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0))],
    ["another door", boxRows(), [AYLA, moved], box("Bo", p(12, 63, -2), p(16, 67, 4), p(14, 64, 0))],
    ["grown", boxRows(), [AYLA, grown], box("Bo", p(10, 63, -2), p(15, 68, 5), p(12, 64, 0))],
    ["grown, the claim pending", boxRows(), [AYLA, { ...grown, pending: true }], null],
    ["grown, the home plot now fitting", farRows, [farGrown], home("Bo", p(40, 64, 0))],
  ];
  for (const [name, regions, claims, added] of cases) {
    const input = { claims, signs: claims.map(signOf) };
    const result = pass(botIn(), { ...input, regions });
    assert.deepEqual(result, added === null ? NOTHING : { ...NOTHING, drop: [2], add: [added] }, name);
    assert.deepEqual(pass(botIn(), { ...input, regions: applied(regions, result) }), NOTHING, `${name}: the next pass`);
  }
});

test("a seen box is judged by its door: a farm touching Bo's home is Bo's, and drops with the sign forgotten", () => {
  const water = p(29, 63, 0);
  const regions = [...boxRows(), seen(3, "Ayla", water, "farm")];
  const bot = botIn(farmAt(water));
  // The farm touches Bo's home (x 2 to 22, shared face of 13 blocks), so it is Bo's, not the stored Ayla row (spec D4).
  assert.deepEqual(pass(bot, { regions, claims: [AYLA], signs: [signOf(AYLA), signOf(BO)] }), {
    ...NOTHING,
    drop: [3],
    add: [field("farm", "Bo", water)],
  });
  assert.deepEqual(pass(bot, { regions, ...AYLA_SIGNS }), { ...NOTHING, drop: [2, 3] }, "the sign forgotten");
});

test("a sign the bot placed on a door undoes the home or box stored for that owner, and adds nothing", () => {
  const placedOn = (of: StoredClaim) => ({ ...of, sign: p(of.door!.x - 1, 64, of.door!.z), placedBy: SELF });
  assert.deepEqual(pass(botIn(), withClaims(AYLA, BO, placedOn(AYLA))), { ...NOTHING, drop: [1] }, "the home");
  assert.deepEqual(pass(botIn(), withClaims(AYLA, BO, placedOn(BO))), { ...NOTHING, drop: [2] }, "the box");
  const placed = placedOn(claim("Ayla", p(21, 64, 0)));
  const signs = [signOf(AYLA), signOf(placed), freeSign(p(21, 64, 0))];
  const free = pass(botIn(), { regions: [seenHouse(1, "Ayla", p(21, 64, 0))], claims: [AYLA, placed], signs });
  assert.deepEqual(free, { ...NOTHING, drop: [1], add: [AYLA_HOME] }, "a free house, its free sign still standing");
  assert.deepEqual(pass(botIn(), withClaims(AYLA, BO, placedOn({ ...AYLA, owner: "Cy" }))), NOTHING, "placed for another name");
});

test("a released even-width pen is not added under another of its middles", () => {
  // 8 wide both ways: middles x -1 or 0, z 17 or 18; only z 18 shares a side with the home plot.
  const ring = ringAt(p(-4, 64, 14), 3, 21);
  const pen = field("pen", "Ayla", p(-1, 64, 18));
  const cases: [string, Point, string, object[]][] = [
    ["the other z", p(-1, 64, 17), "Ayla", []],
    ["both others", p(0, 64, 17), "Ayla", []],
    ["the other x", p(0, 64, 18), "Ayla", []],
    ["no middle of this ring", p(1, 64, 18), "Ayla", [pen]],
    ["another owner", p(0, 64, 17), "Tom", [pen]],
  ];
  for (const [name, centre, owner, expected] of cases) {
    const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind: "pen", centre, owner }];
    assert.deepEqual(pass(botIn(ring), { claims: [AYLA], released }).add, [AYLA_HOME, ...expected], name);
  }
});

/** A sign naming `owner` with no claim read from it. */
const namedSign = (position: Point, owner: string, placedBy: string | null = null): StoredSign => ({ ...sign(position, [owner, "", "", ""]), placedBy });

test("an owner's door broken, their sign still standing: home, farm and pen stay, and nothing is added", () => {
  assert.deepEqual(pass(botIn(LAND), { regions: aylaLand(), signs: [signOf(AYLA)] }), NOTHING);
});

test("a sign beside a stored home with no claim signs for its owner: a new farm beside it is theirs", () => {
  const cases: [string, ProtectedRegion][] = [
    ["a seen home", seen(1, "Ayla", p(0, 64, 0))],
    ["a home she was asked to protect", stored(1, "Ayla", p(0, 64, 0))],
  ];
  for (const [name, row] of cases) {
    const input = { claims: [claim("Tom", p(200, 64, 0))], signs: [signOf(AYLA)] };
    const result = pass(botIn(farmAt(FARM)), { ...input, regions: [row] });
    assert.deepEqual(result, { ...NOTHING, add: [field("farm", "Ayla", FARM), home("Tom", p(200, 64, 0))] }, name);
    assert.deepEqual(pass(botIn(farmAt(FARM)), { ...input, regions: applied([row], result) }), NOTHING, `${name}: the next pass`);
  }
});

test("a sign beside a released house signs for its owner; a released farm, or a claim naming a far door, does not", () => {
  const regions = [seen(2, "Ayla", FARM, "farm")];
  const release = (kind: ReleasedSeen["kind"], centre: Point): ReleasedSeen[] => [{ dimension: DIMENSION, kind, centre, owner: "Ayla" }];
  for (const kind of ["home", null] as const) {
    const result = pass(botIn(farmAt(FARM)), { regions, released: release(kind, p(0, 64, 0)), signs: [signOf(AYLA)] });
    assert.deepEqual(result, NOTHING, `released ${kind}`);
  }
  const byWater = namedSign(p(18, 63, 0), "Ayla");
  assert.deepEqual(pass(botIn(farmAt(FARM)), { regions, released: release("farm", FARM), signs: [byWater] }), { ...NOTHING, drop: [2] });
  const moved = { ...claim("Ayla", p(40, 64, 0)), sign: AYLA.sign };
  const result = pass(botIn(farmAt(FARM)), { regions, released: release("home", p(0, 64, 0)), claims: [moved], signs: [signOf(moved)] });
  assert.deepEqual(result, { ...NOTHING, drop: [2], add: [home("Ayla", p(40, 64, 0))] });
});

test("a sign beside a stored farm, and one naming the bot beside its own home, sign for nobody", () => {
  const byWater = namedSign(p(18, 63, 0), "Ayla");
  const farm = seen(2, "Ayla", FARM, "farm");
  assert.deepEqual(pass(botIn(farmAt(FARM)), { regions: [farm], signs: [byWater] }), { ...NOTHING, drop: [2] });
  const own = stored(1, SELF, p(0, 64, 0));
  const result = pass(botIn(farmAt(FARM)), { regions: [own, farm], signs: [namedSign(AYLA.sign, SELF)] });
  assert.deepEqual(result, { ...NOTHING, drop: [2] });
  // With no stored home either, a sign the bot placed naming itself links no farm to the zone beside it.
  const tom = claim("Tom", p(-21, 64, 0));
  const water = p(18, 63, 0);
  const input = { regions: [seen(3, "Tom", water, "farm")], claims: [tom], signs: [signOf(tom), namedSign(p(0, 64, 0), SELF, SELF)] };
  assert.deepEqual(pass(botIn(farmAt(water)), input), { ...NOTHING, drop: [3], add: [home("Tom", p(-21, 64, 0))] });
});

test("a stored home whose owner's sign still stands keeps their farm from going to a neighbour who signs", () => {
  const bo = claim("Bo", p(-21, 64, 0));
  const regions = [seen(1, "Ayla", p(0, 64, 0)), seen(2, "Ayla", FARM, "farm")];
  const result = pass(botIn(farmAt(FARM)), { regions, claims: [bo], signs: [signOf(bo), signOf(AYLA)] });
  assert.deepEqual(result, { ...NOTHING, add: [home("Bo", p(-21, 64, 0))] });
});

test("a sign with no claim and no stored home keeps a farm while this bot placed it or a door cell beside it is unloaded", () => {
  const regions = [seen(1, "Ayla", FARM, "farm")];
  const at = p(0, 64, 0);
  const all: [number, number][] = [[-1, -1], [-1, 0], [0, -1], [0, 0], [1, -1], [1, 0]];
  const cases: [string, StoredSign, [number, number][], number[]][] = [
    ["placed by the bot", namedSign(at, "Ayla", SELF), all, []],
    ["placed by another", namedSign(at, "Ayla", "Cy"), all, [1]],
    ["one door cell unloaded", namedSign(at, "Ayla", "Cy"), all.filter(([x, z]) => x !== -1 || z !== 0), []],
  ];
  for (const [name, standing, chunks, drop] of cases) {
    const result = pass(botWithChunks(chunks, farmAt(FARM)), { regions, signs: [standing] });
    assert.deepEqual(result, { ...NOTHING, drop }, name);
  }
  // One column past the sign's 23 x 23: the farm's box is x 13 to 25, the sign's -11 to 11.
  const past = p(19, 63, 0);
  const result = pass(botIn(farmAt(past)), { regions: [seen(1, "Ayla", past, "farm")], signs: [namedSign(at, "Ayla", SELF)] });
  assert.deepEqual(result, { ...NOTHING, drop: [1] }, "one column past its 23 blocks");
});

test("a sign with no claim and no stored home writes nothing and gives no new row its owner", () => {
  const tom = claim("Tom", p(-21, 64, 0));
  const water = p(18, 63, 0);
  const result = pass(botIn(farmAt(water)), { claims: [tom], signs: [signOf(tom), namedSign(p(0, 64, 0), "Ayla", SELF)] });
  assert.deepEqual(result, { ...NOTHING, add: [home("Tom", p(-21, 64, 0))] });
});

test("a sign beside a seen box's door keeps its owner signing: the farm linked to it stays theirs, door and claim gone", () => {
  const water = p(29, 63, 0);
  const bot = botIn(farmAt(water));
  // Ayla's own farm there is "a seen box is judged by its door" above; only Bo's needs Bo to sign.
  const regions = [...boxRows(), seen(3, "Bo", water, "farm")];
  assert.deepEqual(pass(bot, { regions, claims: [AYLA], signs: [signOf(AYLA), signOf(BO)] }), NOTHING, "sign standing");
  assert.deepEqual(pass(bot, { regions, ...AYLA_SIGNS }), { ...NOTHING, drop: [2, 3] }, "sign forgotten");
});

test("a home its sign alone signs, released or stored as a box, takes its ground: no free house is added over it", () => {
  const bo = claim("Bo", p(21, 64, 0));
  const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind: "home", centre: p(0, 64, 0), owner: "Ayla" }];
  // A free house at z 14 shares a side with Bo's plot and lies over Ayla's.
  const south = p(0, 64, 14);
  const result = pass(botIn(doors(south)), { claims: [bo], released, signs: [signOf(AYLA), signOf(bo), freeSign(south)] });
  assert.deepEqual(result, { ...NOTHING, add: [home("Bo", p(21, 64, 0))] }, "her released house");
  // Bo's home plot, x 2 to 22 and z -10 to 10, is wider than the box stored for it, z -2 to 4.
  const boxed = { regions: boxRows(), claims: [AYLA], signs: [signOf(AYLA), signOf(BO), freeSign(p(21, 64, -14))] };
  assert.deepEqual(pass(botIn(doors(p(21, 64, -14))), boxed), NOTHING, "his stored box");
});

test("a sign in or one block off a told box of its owner signs, and keeps the chain the bot's village", () => {
  const water = p(29, 63, 0);
  // A told box keeps no door.
  const regions = (owner: string) => [
    stored(1, SELF, p(0, 64, 0)), storedBox(2, owner, p(10, 63, -2), p(14, 67, 4), VILLAGE), seen(3, "Bo", water, "farm", VILLAGE),
  ];
  const cases: [string, string, StoredSign, number[]][] = [
    ["in the box", "Bo", signOf(BO), []],
    ["one block off", "Bo", namedSign(p(15, 64, 0), "Bo"), []],
    ["two blocks off", "Bo", namedSign(p(16, 64, 0), "Bo"), [3]],
    ["a box of another owner", "Tom", signOf(BO), [3]],
  ];
  for (const [name, owner, standing, drop] of cases) {
    assert.deepEqual(pass(botIn(farmAt(water)), { regions: regions(owner), signs: [standing] }), { ...NOTHING, drop }, name);
  }
  const moved = { ...claim("Bo", p(60, 64, 0)), sign: BO.sign };
  const result = pass(botIn(farmAt(water)), { regions: regions("Bo"), claims: [moved], signs: [signOf(moved)] });
  assert.deepEqual(result, { ...NOTHING, drop: [3], add: [home("Bo", p(60, 64, 0))] }, "its claim names a far door");
});

test("a told village box's owner signing next door, claim gone, keeps the village, their door chunk unloaded too", () => {
  const told = storedBox(1, "Bo", p(19, 63, -2), p(23, 67, 2), VILLAGE);
  const signs = [signOf(AYLA), namedSign(p(22, 64, 0), "Bo")];
  const regions = [told, seen(2, "Ayla", p(0, 64, 0), "home", VILLAGE)];
  for (const [name, bot] of [["door gone", botIn()], ["door chunk unloaded", botWithChunks(WITHOUT_X1)]] as const) {
    assert.deepEqual(pass(bot, { regions, claims: [AYLA], signs }), NOTHING, name);
    const added = pass(bot, { regions: [told], claims: [AYLA], signs });
    assert.deepEqual(added.add, [home("Ayla", p(0, 64, 0), VILLAGE)], `${name}: a new row is village at once`);
  }
});
