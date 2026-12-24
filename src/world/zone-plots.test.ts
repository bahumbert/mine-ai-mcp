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
    const bot = botIn(doors(p(21, 64, 0)));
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
    ["another middle", release({ centre: p(0, 65, 0) }), true],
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

test("claims, signs and stored rows of another dimension count for nothing", () => {
  const regions = [{ ...storedBox(1, "Tom", p(8, 64, 0), p(9, 65, 1)), dimension: "the_nether" }];
  const claims = [claim("Ayla", p(0, 64, 0)), claim("Bo", p(21, 64, 0), null, "the_nether")];
  const signs = [{ ...freeSign(p(-21, 64, 0)), dimension: "the_nether" }];
  assert.deepEqual(pass(botIn(doors(p(-21, 64, 0))), { regions, claims, signs }).add, [home("Ayla", p(0, 64, 0))]);
});
