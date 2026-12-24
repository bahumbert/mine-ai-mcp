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

test("with no home signed by another, nothing is added and no block is read", (t) => {
  const own = claim(SELF, p(0, 64, 0));
  for (const claims of [[], [own]]) {
    const bot = botIn({ ...doors(p(21, 64, 0)), ...farmAt(p(17, 63, 0)) });
    const reads = watchReads(t, bot);
    assert.deepEqual(pass(bot, { claims, signs: [freeSign(p(21, 64, 0))] }), NOTHING);
    assert.equal(reads(), 0, `claims ${claims.length}`);
  }
  const bot = botIn(doors(p(21, 64, 0)));
  const reads = watchReads(t, bot);
  pass(bot, { claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(21, 64, 0))] });
  assert.ok(reads() > 0, "the counter sees the door of the free sign being read");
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

test("a seen box stored for a door is not asked again when the claim's box grew", () => {
  const regions = [stored(1, "Ayla", p(0, 64, 0), { seen: true }), storedBox(2, "Bo", p(10, 63, -2), p(14, 67, 4), { seen: true })];
  const grown = { ...claim("Bo", p(12, 64, 0)), max: p(15, 68, 5) };
  assert.deepEqual(pass(botIn(), { regions, claims: [claim("Ayla", p(0, 64, 0)), grown] }), NOTHING);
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
    ["seen farm", stored(1, "Tom", farm, { seen: true }, "farm"), {}],
  ];
  for (const [name, row, village] of cases) {
    const result = pass(botIn(doors(p(34, 64, 0))), { regions: [row], claims: [claim("Ayla", p(0, 64, 0))], signs: [freeSign(p(34, 64, 0))] });
    assert.deepEqual(result.add, [home("Ayla", p(0, 64, 0), village), house("Ayla", p(34, 64, 0), village)], name);
  }
});

test("an own home or a told home in the chain marks its rows village; a seen village home does not", () => {
  const beside = p(21, 64, 0);
  const cases: [string, ProtectedRegion, object][] = [
    ["own home", stored(7, SELF, beside), VILLAGE],
    ["told home", stored(8, "Tom", beside, { village: true }), VILLAGE],
    ["seen village home", stored(9, "Tom", beside, { village: true, seen: true }), {}],
    ["unflagged home of another", stored(10, "Tom", beside), {}],
  ];
  for (const [name, row, village] of cases) {
    const result = pass(botIn(), { regions: [row], claims: [claim("Ayla", p(0, 64, 0))] });
    assert.deepEqual(result, { ...NOTHING, add: [home("Ayla", p(0, 64, 0), village)] }, name);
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
    stored(1, "Ayla", p(0, 64, 0), { seen: true }),
    storedBox(2, "Bo", p(10, 63, -2), p(14, 67, 4), { seen: true }),
    stored(3, "Ayla", p(33, 64, 0), { seen: true }),
  ];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(12, 64, 0))];
  assert.deepEqual(pass(botIn(doors(p(33, 64, 0))), { regions, claims, signs: [freeSign(p(33, 64, 0))] }), NOTHING);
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

/** The rows a store would hold after the adds of a pass, each still seen. */
function asStored(rows: ZonePassResult["add"]): ProtectedRegion[] {
  return rows.map((row, index) => ("kind" in row
    ? stored(index + 1, row.owner, row.centre, { seen: true }, row.kind)
    : storedBox(index + 1, row.owner, row.min, row.max, { seen: true })));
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
    const first = pass(bot, { claims: [AYLA], signs });
    assert.deepEqual(first.add, [AYLA_HOME, ...expected]);
    assert.deepEqual(pass(bot, { claims: [AYLA], signs, regions: asStored(first.add) }).add, [], "second pass");
  });
}

test("claims, signs and stored rows of another dimension count for nothing", () => {
  const regions = [{ ...storedBox(1, "Tom", p(8, 64, 0), p(9, 65, 1)), dimension: "the_nether" }];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(21, 64, 0), null, "the_nether")];
  const signs = [{ ...freeSign(p(-21, 64, 0)), dimension: "the_nether" }];
  assert.deepEqual(pass(botIn(doors(p(-21, 64, 0))), { regions, claims, signs }).add, [home("Ayla", p(0, 64, 0))]);
});
