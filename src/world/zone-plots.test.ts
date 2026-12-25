/** The zone pass (collaboration S1c, spec D3, D4, D7): which homes a bot sees, whose they are, and which are village rows. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ProtectedRegion, ReleasedSeen } from "./protected-regions.js";
import type { StoredClaim, StoredSign } from "../bot-data/sign-claims.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { plotBox, type PlotKind } from "./plots.js";
import { zonePass, type ZonePassInput, type ZonePassResult } from "./zone-plots.js";

const SELF = "TestBot";
const DIMENSION = "overworld";
const NOTHING: ZonePassResult = { add: [], drop: [], village: [] };

const p = (x: number, y: number, z: number) => ({ x, y, z });
type Point = ReturnType<typeof p>;

/** A door with its foot on each of the given cells. */
function doors(...feet: Point[]): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  return Object.fromEntries(feet.flatMap(({ x, y, z }) => [[`${x},${y},${z}`, half("lower")], [`${x},${y + 1},${z}`, half("upper")]]));
}

function botIn(cells: Record<string, FakeCell> = {}, feet = new Vec3(0, 64, -20)) {
  return createFakeBot({ position: feet, groundY: 0, cells }).bot;
}

/** A sign claim on a door: its box is the room behind, x -2..2, y -1..3 and z -2..4 around the door's foot. */
function claim(owner: string, door: Point, placedBy: string | null = null, dimension = DIMENSION): StoredClaim {
  const { x, y, z } = door;
  return {
    dimension, owner, kind: "structure", pending: false, min: p(x - 2, y - 1, z - 2), max: p(x + 2, y + 3, z + 4),
    door, sign: p(x + 1, y, z), placedBy, claimedAt: "2026-12-24T00:00:00Z", checkedAt: "2026-12-24T00:00:00Z",
  };
}

function sign(position: Point, front: string[]): StoredSign {
  const key = `${position.x},${position.y},${position.z}`;
  return { key, dimension: DIMENSION, position, block: "oak_sign", front, back: ["", "", "", ""], placedBy: null, observedAt: "2026-12-24T00:00:00Z" };
}

/** The sign of a free house, east of its door: line 1 empty. */
const freeSign = ({ x, y, z }: Point) => sign(p(x + 1, y, z), ["", "free house", "", ""]);

/** The remembered sign a claim was read from: line 1 names its owner. */
const signOf = ({ sign: position, owner }: StoredClaim) => sign(position, [owner, "", "", ""]);

/** A stored plot row. */
function stored(regionId: number, owner: string, centre: Point, extra: Partial<ProtectedRegion> = {}, kind: PlotKind = "home"): ProtectedRegion {
  const { min, max } = plotBox(kind, centre);
  return { regionId, dimension: DIMENSION, min, max, owner, label: "stored", plot: { kind, centre }, landId: regionId, ...extra };
}

/** A stored row with no plot. */
function storedBox(regionId: number, owner: string, min: Point, max: Point, extra: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return { regionId, dimension: DIMENSION, min, max, owner, label: "stored", landId: null, ...extra };
}

const SEEN = { dimension: DIMENSION, reason: "a signed home seen here", createdBy: SELF, seen: true };
const VILLAGE = { village: true };
/** The expected row of a claimed home plot. */
const home = (owner: string, centre: Point, extra: object = {}) => ({ ...SEEN, kind: "home", centre, owner, label: "home", ...extra });
/** The expected row of a free house. */
const house = (owner: string, centre: Point, extra: object = {}) => ({ ...home(owner, centre, extra), label: "house" });
/** The expected row of a claimed home that cannot be a plot: the claim's box, with its door. */
const box = (owner: string, min: Point, max: Point, door: Point, extra: object = {}) => ({ ...SEEN, min, max, door, owner, label: "home", ...extra });

const pass = (bot: ReturnType<typeof botIn>, input: Partial<ZonePassInput>) =>
  zonePass(bot, { self: SELF, regions: [], claims: [], signs: [], released: [], ...input });

/** Every block or column the pass read: the door search and any block search. */
function watchReads(t: TestContext, bot: ReturnType<typeof botIn>): () => number {
  const cells = t.mock.method(bot, "blockAt");
  const columns = t.mock.method(bot.world, "getColumns");
  return () => cells.mock.callCount() + columns.mock.callCount();
}

test("with no home signed by another and no seen row, nothing is added and no block is read", (t) => {
  const own = claim(SELF, p(0, 64, 0));
  const unseen = [stored(1, SELF, p(0, 64, 0)), { ...stored(2, "Ayla", p(40, 64, 0), { seen: true }), dimension: "the_nether" }];
  for (const [claims, regions] of [[[], []], [[own], []], [[], unseen]] as const) {
    const bot = botIn({ ...doors(p(21, 64, 0)), ...farmAt(p(17, 63, 0)) });
    const reads = watchReads(t, bot);
    assert.deepEqual(pass(bot, { claims, regions, signs: [freeSign(p(21, 64, 0))] }), NOTHING);
    assert.equal(reads(), 0, `claims ${claims.length}, rows ${regions.length}`);
  }
  const bot = botIn(doors(p(21, 64, 0)));
  const reads = watchReads(t, bot);
  pass(bot, { claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(21, 64, 0))] });
  assert.ok(reads() > 0, "the counter sees the door of the free sign being read");
});

test("a claim whose door is in a village warehouse plot writes no row, so the warehouse stays open to a member's chest (collaboration S3 D1)", () => {
  const door = p(0, 64, 0);
  const warehouse = stored(7, "Tom", door, VILLAGE, "warehouse");
  const claimed = claim("Tom", door);
  assert.deepEqual(pass(botIn(), { regions: [warehouse], claims: [claimed], signs: [signOf(claimed)] }).add, []);
});

test("a signed door alone gives its owner's home plot, x -10 to 10", () => {
  const result = pass(botIn(), { claims: [claim("Ayla", p(0, 64, 0))] });
  assert.deepEqual(result, { ...NOTHING, add: [home("Ayla", p(0, 64, 0))] });
  assert.deepEqual([plotBox("home", p(0, 64, 0)).min.x, plotBox("home", p(0, 64, 0)).max.x], [-10, 10]);
});

test("a signed home however far from the bot is added, with the free house touching it", () => {
  const far = p(60, 64, 0);
  const result = pass(botIn(doors(p(81, 64, 0))), { claims: [claim("Ayla", far), claim("Bo", p(500, 64, 0))], signs: [freeSign(p(81, 64, 0))] });
  assert.deepEqual(result.add, [home("Ayla", far), house("Ayla", p(81, 64, 0)), home("Bo", p(500, 64, 0))]);
});

test("a second signed home under 21 apart is the claim's own box, with its door", () => {
  const result = pass(botIn(), { claims: [claim("Ayla", p(0, 64, 0)), claim("Bo", p(12, 64, 0))] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), box("Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0))]);
});

test("signed homes in the same columns at two heights are one plot and one box", () => {
  const result = pass(botIn(), { claims: [claim("Ayla", p(0, 64, 0)), claim("Bo", p(0, 90, 0))] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), box("Bo", p(-2, 89, -2), p(2, 93, 4), p(0, 90, 0))]);
});

test("a free sign beside a door touching a signed home gives that owner's house plot, once", () => {
  const second = sign(p(20, 64, 0), ["", "free house", "", ""]);
  const result = pass(botIn(doors(p(21, 64, 0))), { claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(21, 64, 0)), second] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), house("Ayla", p(21, 64, 0))]);
});

test("a sign with every line empty, or a written first line, is no free house", () => {
  for (const front of [["", "", "", ""], ["Cy", "free house", "", ""]]) {
    const result = pass(botIn(doors(p(21, 64, 0))), { claims: [claim("Ayla", p(0, 64, 0))], signs: [sign(p(22, 64, 0), front)] });
    assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0))], `first line "${front[0]}"`);
  }
});

test("a free sign beside a door a sign names, the bot's own included, is no free house", () => {
  const claims = [claim("Bo", p(0, 64, 0)), claim(SELF, p(21, 64, 0))];
  const result = pass(botIn(doors(p(21, 64, 0))), { claims, signs: [freeSign(p(21, 64, 0))] });
  assert.deepEqual(result.add, [home("Bo", p(0, 64, 0))]);
});

test("a free house never takes the columns of another signed home", () => {
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(33, 64, 0))];
  const result = pass(botIn(doors(p(21, 64, 0))), { claims, signs: [freeSign(p(21, 64, 0))] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), home("Bo", p(33, 64, 0))]);
});

test("a home the bot signed for another writes no row but links the chain", () => {
  const claims = [claim("Bo", p(0, 64, 0)), claim("Ayla", p(21, 64, 0), SELF)];
  const result = pass(botIn(doors(p(42, 64, 0))), { claims, signs: [freeSign(p(42, 64, 0))] });
  assert.deepEqual(result.add, [home("Bo", p(0, 64, 0)), house("Bo", p(42, 64, 0))]);
});

test("a home the bot signed for another is a signed home: its free neighbour takes that name", () => {
  const result = pass(botIn(doors(p(21, 64, 0))), { claims: [claim("Ayla", p(0, 64, 0), SELF)], signs: [freeSign(p(21, 64, 0))] });
  assert.deepEqual(result.add, [house("Ayla", p(21, 64, 0))]);
});

test("two zones of one dimension stay two: each has its own owner and village flag", () => {
  const regions = [stored(1, SELF, p(-21, 64, 0))];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Tom", p(200, 64, 0))];
  const free = [p(221, 64, 0), p(400, 64, 0)];
  const result = pass(botIn(doors(...free)), { regions, claims, signs: free.map(freeSign) });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0), VILLAGE), home("Tom", p(200, 64, 0)), house("Tom", p(221, 64, 0))]);
});

test("a chain with no signed home derives nothing, though another zone is signed", () => {
  const result = pass(botIn(doors(p(21, 64, 0))), {
    regions: [stored(1, SELF, p(0, 64, 0))], claims: [claim("Ayla", p(200, 64, 0))], signs: [freeSign(p(21, 64, 0))],
  });
  assert.deepEqual(result.add, [home("Ayla", p(200, 64, 0))]);
});

test("a free house between two signers has the same owner wherever the bot stands", () => {
  for (const feet of [new Vec3(0, 64, -20), new Vec3(42, 64, -20)]) {
    const claims = [claim("Bo", p(42, 64, 0)), claim("Ayla", p(0, 64, 0))];
    const result = pass(botIn(doors(p(21, 64, 0)), feet), { claims, signs: [freeSign(p(21, 64, 0))] });
    assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), house("Ayla", p(21, 64, 0)), home("Bo", p(42, 64, 0))], `bot at x ${feet.x}`);
  }
});

test("the chain starts at the signed home of lowest x, then of lowest z", () => {
  const cases = [
    { claims: [claim("Ayla", p(21, 64, 0)), claim("Bo", p(0, 64, 0))], free: p(42, 64, 0) },
    { claims: [claim("Ayla", p(0, 64, 0)), claim("Bo", p(0, 64, -21))], free: p(21, 64, 0) },
  ];
  for (const { claims, free } of cases) {
    const result = pass(botIn(doors(free)), { claims, signs: [freeSign(free)] });
    assert.deepEqual(result.add.find((row) => row.label === "house"), house("Bo", free));
  }
});

test("plots join the chain nearest to the plot they link to, not nearest to its start", () => {
  const free = [p(-21, 64, 17), p(42, 64, 0), p(21, 64, 0)];
  const result = pass(botIn(doors(...free)), { claims: [claim("Ayla", p(0, 64, 0))], signs: free.map(freeSign) });
  assert.deepEqual(result.add, [
    home("Ayla", p(0, 64, 0)), house("Ayla", p(21, 64, 0)), house("Ayla", p(42, 64, 0)), house("Ayla", p(-21, 64, 17)),
  ]);
});

test("plots equally near the plot they link to are ordered by x, then by z", () => {
  const free = [p(21, 64, 0), p(0, 64, 21), p(0, 64, -21)];
  const result = pass(botIn(doors(...free)), { claims: [claim("Ayla", p(0, 64, 0))], signs: free.map(freeSign) });
  assert.deepEqual(result.add, [
    home("Ayla", p(0, 64, 0)), house("Ayla", p(0, 64, -21)), house("Ayla", p(0, 64, 21)), house("Ayla", p(21, 64, 0)),
  ]);
});

test("a plot links on a shared side of 4 blocks and not on 3", () => {
  for (const [z, linked] of [[17, true], [18, false]] as const) {
    const free = p(21, 64, z);
    const result = pass(botIn(doors(free)), { claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(free)] });
    assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), ...(linked ? [house("Ayla", free)] : [])], `z ${z}`);
  }
});

test("a free house touching only the own home takes the signer of its chain", () => {
  const result = pass(botIn(doors(p(42, 64, 0))), {
    regions: [stored(1, SELF, p(21, 64, 0))], claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(42, 64, 0))],
  });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0), VILLAGE), house("Ayla", p(42, 64, 0), VILLAGE)]);
});

test("a free house linking to Bo's home, with Ayla first in the chain, is Ayla's", () => {
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(21, 64, 0))];
  const result = pass(botIn(doors(p(42, 64, 0))), { claims, signs: [freeSign(p(42, 64, 0))] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), home("Bo", p(21, 64, 0)), house("Ayla", p(42, 64, 0))]);
});

test("the own, told and seen plots of any kind link a chain by their own box; only a told one makes the bot a member", () => {
  const farm = p(17, 63, 0);
  const cases: [string, ProtectedRegion, object][] = [
    ["own farm", stored(1, SELF, farm, {}, "farm"), {}],
    ["told farm", stored(1, "Tom", farm, { village: true }, "farm"), VILLAGE],
    ["seen farm", seen(1, "Ayla", farm, "farm"), {}],
  ];
  for (const [name, row, village] of cases) {
    const signs = [signOf(AYLA), freeSign(p(34, 64, 0))];
    const result = pass(botIn({ ...doors(p(34, 64, 0)), ...farmAt(farm) }), { regions: [row], claims: [AYLA], signs });
    assert.deepEqual(result, { ...NOTHING, add: [home("Ayla", p(0, 64, 0), village), house("Ayla", p(34, 64, 0), village)] }, name);
  }
});

test("an own home or a told home in the chain marks its rows village; a seen village home does not", () => {
  const beside = p(21, 64, 0);
  const cases: [string, ProtectedRegion, object, ZonePassResult["village"]][] = [
    ["own home", stored(7, SELF, beside), VILLAGE, []],
    ["told home", stored(8, "Tom", beside, { village: true }), VILLAGE, []],
    ["seen village home", seen(9, "Tom", beside, "home", VILLAGE), {}, [{ regionId: 9, village: false }]],
    ["unflagged home of another", stored(10, "Tom", beside), {}, []],
  ];
  for (const [name, row, flag, village] of cases) {
    const tomsSign = sign(p(22, 64, 0), ["Tom", "", "", ""]);
    const result = pass(botIn(), { regions: [row], claims: [AYLA], signs: [signOf(AYLA), tomsSign] });
    assert.deepEqual(result, { ...NOTHING, add: [home("Ayla", p(0, 64, 0), flag)], village }, name);
  }
});

test("a village chain marks its plain box village too", () => {
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(12, 64, 0))];
  const result = pass(botIn(), { regions: [stored(1, SELF, p(-21, 64, 0))], claims });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0), VILLAGE), box("Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0), VILLAGE)]);
});

test("a stored home of another owner holding a signed door links the chain", () => {
  const regions = [stored(1, "Ayla", p(8, 64, 0))];
  const result = pass(botIn(doors(p(29, 64, 0))), { regions, claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(29, 64, 0))] });
  assert.deepEqual(result.add, [box("Ayla", p(-2, 63, -2), p(2, 67, 4), p(0, 64, 0)), house("Ayla", p(29, 64, 0))]);
});

test("a stored home of another owner holding no signed door links nothing", () => {
  const regions = [stored(1, "Tom", p(21, 64, 0))];
  const result = pass(botIn(doors(p(42, 64, 0))), { regions, claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(42, 64, 0))] });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0))]);
});

test("a protect_area home of its owner on the door: nothing added for it, and the chain holds", () => {
  const regions = [stored(1, "Ayla", p(0, 64, 0))];
  const result = pass(botIn(doors(p(21, 64, 0))), { regions, claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(21, 64, 0))] });
  assert.deepEqual(result.add, [house("Ayla", p(21, 64, 0))]);
});

test("a row overlapping a stored row's columns, at any height, is a claim's box or nothing for a free house", () => {
  const regions = [storedBox(1, "Tom", p(8, 120, 0), p(9, 121, 1)), storedBox(2, "Tom", p(30, 120, 0), p(31, 121, 1))];
  const result = pass(botIn(doors(p(21, 64, 0))), { regions, claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(21, 64, 0))] });
  assert.deepEqual(result.add, [box("Ayla", p(-2, 63, -2), p(2, 67, 4), p(0, 64, 0))]);
});

test("a row already stored is not asked for again", () => {
  const regions = [
    seen(1, "Ayla", p(0, 64, 0)),
    seenBox(2, "Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0)),
    seenHouse(3, "Ayla", p(33, 64, 0)),
  ];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(12, 64, 0))];
  const signs = [...claims.map(signOf), freeSign(p(33, 64, 0))];
  assert.deepEqual(pass(botIn(doors(p(33, 64, 0))), { regions, claims, signs }), NOTHING);
});

test("two signs naming one owner on one door give one row", () => {
  const second = { ...claim("Ayla", p(0, 64, 0)), sign: p(-1, 64, 0) };
  assert.deepEqual(pass(botIn(), { claims: [claim("Ayla", p(0, 64, 0)), second] }).add, [home("Ayla", p(0, 64, 0))]);
});

test("a home released by its owner at its door is not added; another release keeps nothing out", () => {
  const release = (extra: Partial<ReleasedSeen>): ReleasedSeen[] => [{ dimension: DIMENSION, kind: "home", centre: p(0, 64, 0), owner: "Ayla", ...extra }];
  const cases: [string, ReleasedSeen[], boolean][] = [
    ["her home", release({}), false],
    ["her box", release({ kind: null }), false],
    ["a farm on that middle", release({ kind: "farm" }), true],
    ["another owner", release({ owner: "Tom" }), true],
    ["a middle outside the claim's box", release({ centre: p(0, 68, 0) }), true],
    ["another dimension", release({ dimension: "the_nether" }), true],
  ];
  for (const [name, released, added] of cases) {
    const result = pass(botIn(), { claims: [claim("Ayla", p(0, 64, 0))], released });
    assert.deepEqual(result.add, added ? [home("Ayla", p(0, 64, 0))] : [], name);
  }
});

test("a release of Bo's house adds neither plot nor box, and the free house touching only his plot stays Ayla's", () => {
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(12, 64, 0))];
  const bo = box("Bo", p(10, 63, -2), p(14, 67, 4), p(12, 64, 0));
  for (const [kind, owner, expected] of [[null, "Bo", []], ["home", "Bo", []], [null, "Tom", [bo]]] as const) {
    const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind, centre: p(12, 64, 0), owner }];
    const result = pass(botIn(doors(p(33, 64, 0))), { claims, released, signs: [freeSign(p(33, 64, 0))] });
    assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), ...expected, house("Ayla", p(33, 64, 0))], `${kind} of ${owner}`);
  }
});

test("a released free house is not added, and the chain goes on through it", () => {
  const free = [p(21, 64, 0), p(42, 64, 0)];
  const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind: "home", centre: p(21, 64, 0), owner: "Ayla" }];
  const result = pass(botIn(doors(...free)), { claims: [claim("Ayla", p(0, 64, 0))], signs: free.map(freeSign), released });
  assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0)), house("Ayla", p(42, 64, 0))]);
});

/** A water cell with tilled soil on its four sides: the middle of a farm. */
function farmAt({ x, y, z }: Point): Record<string, FakeCell> {
  const soil: FakeCell = { name: "farmland", properties: { moisture: 7 } };
  return {
    [`${x},${y},${z}`]: "water",
    ...Object.fromEntries([[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]].map(([atX, atZ]) => [`${atX},${y},${atZ}`, soil])),
  };
}

/** A closed fence ring from `min` to `max` on the row of `min`, with a gate in the middle of its first z side. */
function ringAt(min: Point, maxX: number, maxZ: number, post = "oak_fence"): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = min.x; x <= maxX; x++) {
    for (let z = min.z; z <= maxZ; z++) if (x === min.x || x === maxX || z === min.z || z === maxZ) cells[`${x},${min.y},${z}`] = post;
  }
  cells[`${Math.floor((min.x + maxX) / 2)},${min.y},${min.z}`] = "oak_fence_gate";
  return cells;
}

/** The expected row of a farm or pen. */
const field = (kind: "farm" | "pen", owner: string, centre: Point, extra: object = {}) => ({ ...SEEN, kind, centre, owner, label: kind, ...extra });

const AYLA = claim("Ayla", p(0, 64, 0));
const AYLA_HOME = home("Ayla", p(0, 64, 0));

/** Each case's cells around Ayla's signed home, and the rows the pass adds beside her home plot. */
function addedBesideAyla(cases: [string, Record<string, FakeCell>, object[]][]): void {
  for (const [name, cells, expected] of cases) assert.deepEqual(pass(botIn(cells), { claims: [AYLA] }).add, [AYLA_HOME, ...expected], name);
}

test("water beside tilled soil is a farm where its plot shares 4 blocks of a side with the home plot", () => {
  const farm = (at: Point) => [field("farm", "Ayla", at)];
  addedBesideAyla([
    ["water 17 east", farmAt(p(17, 63, 0)), farm(p(17, 63, 0))],
    ["two blocks off", farmAt(p(19, 63, 0)), []],
    ["a side of 4", farmAt(p(17, 63, 13)), farm(p(17, 63, 13))],
    ["a side of 3", farmAt(p(17, 63, 14)), []],
    ["no tilled soil beside the water", { "17,63,0": "water" }, []],
    ["soil with no water", { ...farmAt(p(17, 63, 0)), "17,63,0": "dirt" }, []],
  ]);
});

test("farms are read around a plot 48 blocks from the feet, not 49", () => {
  for (const [z, read] of [[-48, true], [-49, false]] as const) {
    const result = pass(botIn(farmAt(p(17, 63, 0)), new Vec3(0, 64, z)), { claims: [AYLA] });
    assert.deepEqual(result.add, [AYLA_HOME, ...(read ? [field("farm", "Ayla", p(17, 63, 0))] : [])], `feet z ${z}`);
  }
});

test("a farm and the pen linked to it follow the home in chain order", () => {
  const cells = { ...farmAt(p(17, 63, 0)), ...ringAt(p(29, 64, -2), 33, 2) };
  const result = pass(botIn(cells), { claims: [AYLA] });
  assert.deepEqual(result.add, [AYLA_HOME, field("farm", "Ayla", p(17, 63, 0)), field("pen", "Ayla", p(31, 64, 0))]);
});

test("a fence or wall ring with a gate, at most 13 wide and closing in a cell, is a pen around its middle", () => {
  const pen = [field("pen", "Ayla", p(0, 64, 18))];
  const small = ringAt(p(-2, 64, 16), 2, 20);
  addedBesideAyla([
    ["fences", small, pen],
    ["walls", ringAt(p(-2, 64, 16), 2, 20, "cobblestone_wall"), pen],
    ["a line", Object.fromEntries([-2, -1, 0, 1, 2].map((x) => [`${x},64,18`, x === 0 ? "oak_fence_gate" : "oak_fence"])), []],
    ["a gap", { ...small, "2,64,18": "air" }, []],
    ["no gate", { ...small, "0,64,16": "oak_fence" }, []],
    ["13 wide", ringAt(p(-6, 64, 12), 6, 24), pen],
    ["14 on x", ringAt(p(-6, 64, 12), 7, 24), []],
    ["14 on z", ringAt(p(-6, 64, 12), 6, 25), []],
  ]);
});

test("an even pen takes the rounding of its middle that links, the lower one first", () => {
  const cases: [string, number, Point][] = [
    ["only the higher z links", 14, p(-1, 64, 18)],
    ["only the lower z links", 15, p(-1, 64, 18)],
  ];
  for (const [name, z, middle] of cases) {
    const result = pass(botIn(ringAt(p(-4, 64, z), 3, z + 7)), { claims: [AYLA] });
    assert.deepEqual(result.add, [AYLA_HOME, field("pen", "Ayla", middle)], name);
  }
});

test("a farm and a pen touching only the own home are the signer's, and village", () => {
  const own = stored(1, SELF, p(21, 64, 0));
  const cells = { ...farmAt(p(21, 63, 17)), ...ringAt(p(37, 64, -2), 41, 2) };
  const result = pass(botIn(cells), { regions: [own], claims: [AYLA] });
  assert.deepEqual(result.add, [
    home("Ayla", p(0, 64, 0), VILLAGE), field("farm", "Ayla", p(21, 63, 17), VILLAGE), field("pen", "Ayla", p(39, 64, 0), VILLAGE),
  ]);
});

test("the bot's own farm row keeps its water from being added", () => {
  const own = stored(1, SELF, p(17, 63, 0), {}, "farm");
  assert.deepEqual(pass(botIn(farmAt(p(17, 63, 0))), { regions: [own], claims: [AYLA] }).add, [AYLA_HOME]);
});

test("a farm one chain holds keeps out an overlapping farm of a later chain, and what hangs on it", () => {
  const cells = { ...farmAt(p(0, 63, 17)), ...farmAt(p(0, 63, 23)), ...ringAt(p(-16, 64, 26), -12, 30) };
  const result = pass(botIn(cells, new Vec3(0, 64, 10)), { claims: [claim("Bo", p(6, 64, 40)), AYLA] });
  assert.deepEqual(result.add, [AYLA_HOME, field("farm", "Ayla", p(0, 63, 17)), home("Bo", p(6, 64, 40))]);
});

test("a found plot overlapping a box written in this pass links nothing", () => {
  const bo = { ...claim("Bo", p(12, 64, 0)), max: p(24, 67, 4) };
  const cells = { ...farmAt(p(29, 63, 0)), ...ringAt(p(41, 64, -2), 45, 2) };
  const result = pass(botIn(cells), { claims: [AYLA, bo] });
  assert.deepEqual(result.add, [AYLA_HOME, box("Bo", p(10, 63, -2), p(24, 67, 4), p(12, 64, 0))]);
});

test("a release at the door keeps the house out though the claim's area does not hold the door", () => {
  const area = { ...AYLA, kind: "area" as const, min: p(1, 64, 0), max: p(1, 64, 0) };
  const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind: "home", centre: p(0, 64, 0), owner: "Ayla" }];
  assert.deepEqual(pass(botIn(), { claims: [area], released }).add, []);
});

test("a ring with a side in a chunk the server has not sent is no pen", () => {
  const cells = ringAt(p(-2, 64, 16), 2, 20);
  const east: [number, number][] = [[0, 0], [0, 1]];
  for (const [loadedColumns, expected] of [[[...east, [-1, 1]], [field("pen", "Ayla", p(0, 64, 18))]], [east, []]] as const) {
    const { bot } = createFakeBot({ position: new Vec3(0, 64, -20), groundY: 0, cells, loadedColumns });
    assert.deepEqual(pass(bot, { claims: [AYLA] }).add, [AYLA_HOME, ...expected], `${loadedColumns.length} chunks`);
  }
});

test("a released farm is not added, and the chain goes on through it", () => {
  const cells = { ...farmAt(p(17, 63, 0)), ...ringAt(p(29, 64, -2), 33, 2) };
  const release = (owner: string): ReleasedSeen[] => [{ dimension: DIMENSION, kind: "farm", centre: p(17, 63, 0), owner }];
  const farm = field("farm", "Ayla", p(17, 63, 0));
  for (const [owner, expected] of [["Ayla", []], ["Tom", [farm]]] as const) {
    const result = pass(botIn(cells), { claims: [AYLA], released: release(owner) });
    assert.deepEqual(result.add, [AYLA_HOME, ...expected, field("pen", "Ayla", p(31, 64, 0))], owner);
  }
});

test("a sign the bot placed wins on its door, in either order: no row over the house it is building", () => {
  const door = p(0, 64, 0);
  const placed = { ...claim("Ayla", door, SELF), sign: p(-1, 64, 0) };
  const free = p(21, 64, 0);
  for (const [name, claims] of [["placed last", [claim("Ayla", door), placed]], ["placed first", [placed, claim("Ayla", door)]]] as const) {
    const result = pass(botIn(doors(free)), { claims, signs: [freeSign(free)] });
    assert.deepEqual(result.add, [house("Ayla", free)], name);
  }
});

test("a told village box on a claimed door makes the bot a member; one elsewhere, seen or no village one does not", () => {
  const claims = [AYLA, { ...claim("Bo", p(21, 64, 0)), max: p(23, 67, 2) }];
  const bo = home("Bo", p(21, 64, 0));
  const at = (east: number, extra: Partial<ProtectedRegion>) => storedBox(1, "Bo", p(19 + east, 63, -2), p(23 + east, 67, 2), extra);
  const cases: [string, ProtectedRegion, object[]][] = [
    ["told village box on the door", at(0, { village: true }), [home("Ayla", p(0, 64, 0), VILLAGE)]],
    ["told village box 100 east", at(100, { village: true }), [AYLA_HOME, bo]],
    ["seen village box on the door", at(0, { village: true, seen: true }), [AYLA_HOME]],
    ["box of no village on the door", at(0, {}), [AYLA_HOME]],
  ];
  for (const [name, row, expected] of cases) assert.deepEqual(pass(botIn(), { claims, regions: [row] }).add, expected, name);
});

test("a released house stays out through any door its claim's box holds, up to the box's edge", () => {
  const room = (door: Point) => ({ ...claim("Bo", door), min: p(10, 63, -2), max: p(14, 67, 4) });
  const rooms = [room(p(12, 64, 0)), room(p(12, 64, 2))];
  const released = (kind: ReleasedSeen["kind"], centre: Point): ReleasedSeen[] => [{ dimension: DIMENSION, kind, centre, owner: "Bo" }];
  const atFirstDoor = released(null, p(12, 64, 0));
  assert.deepEqual(pass(botIn(), { claims: [AYLA, ...rooms], released: atFirstDoor }).add, [AYLA_HOME]);
  assert.deepEqual(pass(botIn(), { claims: rooms, released: atFirstDoor }).add, []);
  for (const [centre, expected] of [[p(14, 64, 4), []], [p(15, 64, 0), [home("Bo", p(12, 64, 0))]]] as const) {
    const result = pass(botIn(), { claims: [room(p(12, 64, 0))], released: released("home", centre) });
    assert.deepEqual(result.add, expected, `released at x ${centre.x}`);
  }
});

/** The rows a store would hold after the adds of a pass, each still seen, their ids from `first`. */
function asStored(rows: ZonePassResult["add"], first = 1): ProtectedRegion[] {
  return rows.map((row, index) => {
    const extra = { seen: true as const, label: row.label, ...(row.village === true ? VILLAGE : {}) };
    return "kind" in row
      ? stored(first + index, row.owner, row.centre, extra, row.kind)
      : storedBox(first + index, row.owner, row.min, row.max, { ...extra, door: row.door! });
  });
}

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

const HOUSES = [p(21, 64, 0), p(21, 64, 15)];
const OVERLAPS: [string, Record<string, FakeCell>, StoredSign[], object[]][] = [
  ["two free houses, a farm at the second", { ...doors(...HOUSES), ...farmAt(p(21, 63, 32)) }, HOUSES.map(freeSign), [house("Ayla", HOUSES[0]!)]],
  ["two farms, a pen at the second", { ...farmAt(p(17, 63, 0)), ...farmAt(p(17, 63, 12)), ...ringAt(p(15, 64, 24), 19, 28) }, [], [field("farm", "Ayla", p(17, 63, 0))]],
  ["a farm and a free house, a pen at the house", { ...farmAt(p(17, 63, 0)), ...doors(p(21, 64, 12)), ...ringAt(p(19, 64, 28), 23, 32) }, [freeSign(p(21, 64, 12))], [field("farm", "Ayla", p(17, 63, 0))]],
];
for (const [name, cells, signs, expected] of OVERLAPS) {
  test(`a found plot overlapping one a chain holds is none and links nothing, on every pass: ${name}`, () => {
    const bot = botIn(cells);
    const input = { claims: [AYLA], signs: [signOf(AYLA), ...signs] };
    const first = pass(bot, input);
    assert.deepEqual(first.add, [AYLA_HOME, ...expected]);
    assert.deepEqual(pass(bot, { ...input, regions: asStored(first.add) }), NOTHING, "second pass");
  });
}

test("claims, signs and stored rows of another dimension count for nothing", () => {
  const regions = [{ ...storedBox(1, "Tom", p(8, 64, 0), p(9, 65, 1)), dimension: "the_nether" }];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(21, 64, 0), null, "the_nether")];
  const signs = [{ ...freeSign(p(-21, 64, 0)), dimension: "the_nether" }];
  assert.deepEqual(pass(botIn(doors(p(-21, 64, 0))), { regions, claims, signs }).add, [home("Ayla", p(0, 64, 0))]);
});

/** A seen row as the pass stored it: a plot labelled by its kind. */
function seen(regionId: number, owner: string, centre: Point, kind: PlotKind = "home", extra: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return stored(regionId, owner, centre, { seen: true, label: kind, ...extra }, kind);
}

/** A seen free house. */
const seenHouse = (regionId: number, owner: string, centre: Point) => seen(regionId, owner, centre, "home", { label: "house" });
/** A seen plain box: a claimed home that could not be a plot, with its sign's door. */
const seenBox = (regionId: number, owner: string, min: Point, max: Point, door: Point) =>
  storedBox(regionId, owner, min, max, { seen: true, door, label: "home" });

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

test("a seen box is judged by its door: it stays with its sign standing, claim gone, and keeps the farm linked to it", () => {
  const water = p(29, 63, 0);
  const regions = [...boxRows(), seen(3, "Ayla", water, "farm")];
  const bot = botIn(farmAt(water));
  assert.deepEqual(pass(bot, { regions, claims: [AYLA], signs: [signOf(AYLA), signOf(BO)] }), NOTHING);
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

test("a home its sign alone signs, released or stored as a box, takes its ground: no farm is added over it", () => {
  const bo = claim("Bo", p(21, 64, 0));
  const released: ReleasedSeen[] = [{ dimension: DIMENSION, kind: "home", centre: p(0, 64, 0), owner: "Ayla" }];
  const result = pass(botIn(farmAt(p(4, 63, 0))), { claims: [bo], released, signs: [signOf(AYLA), signOf(bo)] });
  assert.deepEqual(result, { ...NOTHING, add: [home("Bo", p(21, 64, 0))] }, "her released house");
  // Bo's home plot, x 2 to 22 and z -10 to 10, is wider than the box stored for it, z -2 to 4.
  const boxed = { regions: boxRows(), claims: [AYLA], signs: [signOf(AYLA), signOf(BO)] };
  assert.deepEqual(pass(botIn(farmAt(p(17, 63, -12))), boxed), NOTHING, "his stored box");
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
