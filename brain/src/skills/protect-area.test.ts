// protect_area is for another player's home only, and release_area refuses a plot or built box of the bot's own land
// (plan 2026-12-21-land-plots-w2 Task 12). Runs through `runStep`, the dispatch the model's steps reach.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { planTemplate } from "../building/plan.ts";
import { stageCells } from "../building/stage-progress.ts";
import { TEMPLATES } from "../building/templates.ts";
import type { KnownPen } from "../memory.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { OWN_LAND_REFUSAL } from "./protect-area.ts";

/** The bot (Ayla) stands at the origin; Tom stands at x 10.5, z -3.5 in view. */
function withTomInView(runtime: FakeRuntime): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, players: [{ username: "Tom", position: { x: 10.5, y: 64, z: -3.5 } }] };
  return runtime;
}

const aylaContext = (runtime: FakeRuntime) => contextFor(runtime, { self: "Ayla" });
const box = (x: number) => ({ min: { x, y: 60, z: 0 }, max: { x: x + 2, y: 70, z: 2 } });

test("protect_area for Tom makes one home plot around him, owner Tom", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(runtime.plotRequests.length, 1);
  assert.deepEqual(runtime.plotRequests[0], { kind: "home", centre: { x: 10, y: 64, z: -4 }, label: "Tom's home", reason: "I chose to protect Tom's home.", owner: "Tom" });
  assert.equal(runtime.areas.length, 1);
  assert.equal(runtime.areas[0]?.owner, "Tom");
  assert.ok(runtime.areas[0]?.plot !== undefined, "the stored row is a plot");
});

test("again: protect_area for Tom answers already protected and stores nothing new", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const context = aylaContext(runtime);
  await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, context);
  const again = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, context);
  assert.equal(again.status, "done");
  assert.equal(again.detail, "Tom's home is already protected as #1");
  assert.equal(runtime.plotRequests.length, 1, "no second plot request");
});

test("protect_area for Tom names the house in the way, not another's pen under his plot", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const plot = (regionId: number, kind: "home" | "pen", centre: { x: number; y: number; z: number }, owner: string) =>
    ({ regionId, label: kind, owner, ...plotBox(kind, centre), plot: { kind, centre }, landId: regionId, village: true as const });
  runtime.areas.push(plot(1, "pen", { x: -4, y: 64, z: -4 }, "Sam"), plot(2, "home", { x: 26, y: 64, z: -4 }, "Cy"));
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail, /#2 /u);
});

test("protect_area for itself is refused with what to do", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const result = await runStep({ skill: "protect_area", player: "Ayla", label: "my place" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, OWN_LAND_REFUSAL);
  assert.equal(runtime.plotRequests.length, 0);
});

// A seen row (collaboration S1c) is another's land read from a sign: only its owner may open it, whatever the case of the name.
const SEEN_VILLAGE_BOX: ProtectedArea = { regionId: 5, label: "house of Ayla", owner: "Ayla", min: { x: 20, y: 60, z: -2 }, max: { x: 22, y: 70, z: 2 }, landId: 5, village: true, seen: true };
const SEEN_PLAIN_BOX: ProtectedArea = { regionId: 5, label: "Ayla's box", owner: "Ayla", min: { x: 20, y: 60, z: -2 }, max: { x: 22, y: 70, z: 2 }, landId: 5, seen: true };
const SEEN_HOME_PLOT: ProtectedArea = { regionId: 5, label: "Ayla's home", owner: "Ayla", ...plotBox("home", { x: 21, y: 64, z: 0 }), plot: { kind: "home", centre: { x: 21, y: 64, z: 0 } }, landId: 5, village: true, seen: true };

for (const [row, name, requester, opens] of [
  [SEEN_VILLAGE_BOX, "a seen village box", "ayla", true],
  [SEEN_VILLAGE_BOX, "a seen village box", "AYLA", true],
  [SEEN_VILLAGE_BOX, "a seen village box", "Tom", false],
  [SEEN_VILLAGE_BOX, "a seen village box", undefined, false],
  [SEEN_PLAIN_BOX, "a seen plain box", "ayla", true],
  [SEEN_PLAIN_BOX, "a seen plain box", "Tom", false],
  [SEEN_PLAIN_BOX, "a seen plain box", undefined, false],
  [SEEN_HOME_PLOT, "a seen home plot", "ayla", true],
  [SEEN_HOME_PLOT, "a seen home plot", "Tom", false],
] as const) {
  test(`release_area of ${name} of Ayla, asked by ${requester ?? "nobody"}: ${opens ? "given back" : "refused, nothing removed"}`, async () => {
    const runtime = new FakeRuntime();
    runtime.areas.push({ ...row });
    const result = await runStep({ skill: "release_area", area: 5 }, contextFor(runtime, { self: "Dirk", requester }));
    if (opens) {
      assert.deepEqual(result, { status: "done", detail: "released area #5: I may dig and place blocks there again" });
      assert.equal(runtime.submitted.filter((call) => call.tool === "unprotect_region").length, 1);
    } else {
      assert.deepEqual(result, { status: "failed", detail: 'that is "Ayla"\'s land, seen from a sign: only "Ayla" may open it' });
      assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false);
      assert.equal(runtime.areas.length, 1);
    }
  });
}

// A village warehouse of another member is refused with its own words (collaboration S3 Task 3): a warehouse, not a house or farm.
test("release_area of a village warehouse of Dirk, asked by Tom: refused with the warehouse words, nothing removed", async () => {
  const runtime = new FakeRuntime();
  const centre = { x: 21, y: 64, z: 0 };
  runtime.areas.push({ regionId: 6, label: "Dirk's warehouse", owner: "Dirk", ...plotBox("warehouse", centre), plot: { kind: "warehouse", centre }, landId: 6, village: true });
  const result = await runStep({ skill: "release_area", area: 6 }, contextFor(runtime, { self: "Ayla", requester: "Tom" }));
  assert.deepEqual(result, { status: "failed", detail: 'that is a warehouse of "Dirk" on your shared land: it stays protected' });
  assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false);
  assert.equal(runtime.areas.length, 1);
});

test("protect_area for Tom is not answered already protected by his seen farm after the store refuses the plot", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const farm = plotBox("farm", { x: 20, y: 64, z: 0 });
  runtime.areas.push({ regionId: 1, label: "Tom's farm", owner: "Tom", min: farm.min, max: farm.max, plot: { kind: "farm", centre: { x: 20, y: 64, z: 0 } }, landId: 1, dimension: "minecraft:overworld", seen: true });
  const bob = plotBox("home", { x: 0, y: 64, z: 0 });
  runtime.areas.push({ regionId: 2, label: "Bob's home", owner: "Bob", min: bob.min, max: bob.max, plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: 2, dimension: "minecraft:overworld" });
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  const detail = "detail" in result ? result.detail : undefined;
  assert.notEqual(detail, "Tom's home is already protected as #1", "a seen row of Tom's is not protection");
});

test("protect_area for Tom over his own seen home asks the store, which tells the row: it is not seen any more", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const home = plotBox("home", { x: 10, y: 64, z: -4 });
  runtime.areas.push({ regionId: 1, label: "Tom's home", owner: "Tom", min: home.min, max: home.max, plot: { kind: "home", centre: { x: 10, y: 64, z: -4 } }, landId: 1, dimension: "minecraft:overworld", seen: true });
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(runtime.plotRequests.length, 1, "the seen row is not counted as already protected: the store is asked");
  assert.equal(runtime.areas[0]?.seen, undefined);
});

// release_area: one row of the table per case; each names the area it releases or refuses, and what the store keeps.
const RELEASE_CASES: ReadonlyArray<{ name: string; area: ProtectedArea; status: "done" | "failed"; detail: string | RegExp; left: number }> = [
  {
    name: "release_area refuses a farm plot of its own land, and keeps it",
    area: { regionId: 5, label: "farm", owner: "Ayla", min: { x: -6, y: 60, z: -6 }, max: { x: 6, y: 74, z: 6 }, plot: { kind: "farm", centre: { x: 0, y: 64, z: 0 } }, landId: null },
    status: "failed",
    detail: "area #5 is your farm's plot: it is given back with its build",
    left: 1,
  },
  {
    name: "release_area refuses a built box of its own land",
    area: { regionId: 7, label: "house", owner: "Ayla", ...box(0), landId: 5 },
    status: "failed",
    detail: /^area #7 is part of your land/u,
    left: 1,
  },
  {
    name: "release_area still releases Tom's area",
    area: { regionId: 6, label: "Tom's home", owner: "Tom", min: { x: 0, y: 60, z: 0 }, max: { x: 20, y: 80, z: 20 }, plot: { kind: "home", centre: { x: 10, y: 64, z: 10 } }, landId: 6 },
    status: "done",
    detail: "released area #6: I may dig and place blocks there again",
    left: 0,
  },
  {
    name: "release_area releases an own plain box (a farm's, no plot, no land)",
    area: { regionId: 8, label: "farm wheat", owner: "Ayla", ...box(0) },
    status: "done",
    detail: "released area #8: I may dig and place blocks there again",
    left: 0,
  },
];

for (const row of RELEASE_CASES) {
  test(row.name, async () => {
    const runtime = new FakeRuntime();
    runtime.areas.push(row.area);
    const result = await runStep({ skill: "release_area", area: row.area.regionId }, aylaContext(runtime));
    assert.equal(result.status, row.status);
    if (typeof row.detail === "string") assert.equal(result.detail, row.detail);
    else assert.match(result.detail ?? "", row.detail);
    assert.equal(runtime.areas.length, row.left, "the store keeps or drops the area as the case says");
  });
}

const HOME_DOOR = { x: 0, y: 64, z: 2 };

/** Ayla's home plot on HOME_DOOR with one built box in it, as a build left them. */
function withHomePlot(runtime = new FakeRuntime()): FakeRuntime {
  runtime.seedLand({ home: HOME_DOOR, owner: "Ayla" });
  runtime.areas.push({ regionId: 20, label: "small medieval house", owner: "Ayla", min: { x: -3, y: 63, z: 1 }, max: { x: 3, y: 69, z: 8 }, landId: 1 });
  return runtime;
}

/** Ayla's land with a home on HOME_DOOR, and the farms or pens given. */
function seededLand(land: Omit<Parameters<FakeRuntime["seedLand"]>[0], "home" | "owner">): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOME_DOOR, owner: "Ayla", ...land });
  return runtime;
}

const release = (runtime: FakeRuntime, extra: Parameters<typeof contextFor>[1] = {}) => runStep({ skill: "release_area", area: 1 }, contextFor(runtime, { self: "Ayla", ...extra }));

test("release_area gives back a home plot that holds no house, with its built boxes; a second one finds nothing", async () => {
  const runtime = withHomePlot();
  const first = await release(runtime);
  assert.deepEqual(first, { status: "done", detail: "released the home plot #1 and its 1 built box" });
  assert.deepEqual(runtime.areas, []);
  const second = await release(runtime);
  assert.equal(second.status, "failed");
  assert.match(second.detail ?? "", /REGION_NOT_FOUND/u);
});

// Spec 2026-12-24-door-first "What the early door changes": the door goes in with the floor, so a house is standing there
// from its first stage on.
test("release_area keeps the home plot of a house of which only the floor and the door stand", async () => {
  const runtime = withHomePlot();
  const plan = planTemplate(TEMPLATES.get("medieval-small")!, { door: HOME_DOOR, facing: "north" });
  for (const cell of stageCells(plan, plan.stages[0]!)) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  const result = await release(runtime);
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^area #1 has a door at its middle .*: a house stands there/u);
  assert.equal(runtime.areas.length, 2);
});

const buildRelease = (area: number) => `area #${area} is part of your land: it is given back with its build`;

/** A release_area of an own box or plot that is refused with the step that gives it back; the refusal removes no row. */
const REFUSED_RELEASES: readonly { name: string; setup: () => FakeRuntime; area: number; extra?: Parameters<typeof contextFor>[1]; detail: string }[] = [
  { name: "the house box of a home plot with no house names that plot", setup: () => withHomePlot(), area: 20, detail: "area #20 is part of your land: it is given back with its home plot: release_area #1" },
  { name: "the house box of a home plot with a house names no home plot", setup: () => withHomePlot(), area: 20, extra: { home: () => homeRecord("overworld") }, detail: buildRelease(20) },
  { name: "a farm plot of a land with a home names no home plot", setup: () => seededLand({ farms: [{ x: 17, y: 64, z: 2 }] }), area: 2, detail: "area #2 is your farm's plot: it is given back with its build" },
  { name: "a pen plot of a land with a home names no home plot", setup: () => seededLand({ pens: [{ x: 18, y: 64, z: 2 }] }), area: 2, detail: buildRelease(2) },
  {
    name: "the house box of a second home plot of the land names that plot",
    setup: () => {
      const runtime = withHomePlot();
      runtime.areas.push({ regionId: 3, label: "home", owner: "Ayla", min: { x: 30, y: 63, z: -8 }, max: { x: 50, y: 69, z: 12 }, plot: { kind: "home", centre: { x: 40, y: 64, z: 2 } }, landId: 1 });
      runtime.areas.push({ regionId: 21, label: "small medieval house", owner: "Ayla", min: { x: 38, y: 63, z: 0 }, max: { x: 42, y: 69, z: 4 }, landId: 1 });
      return runtime;
    },
    area: 21,
    detail: "area #21 is part of your land: it is given back with its home plot: release_area #3",
  },
];

for (const row of REFUSED_RELEASES) {
  test(`release_area of ${row.name}, with the whole text, and removes no row`, async () => {
    const runtime = row.setup();
    const rows = runtime.areas.length;
    const result = await runStep({ skill: "release_area", area: row.area }, contextFor(runtime, { self: "Ayla", ...row.extra }));
    assert.deepEqual(result, { status: "failed", detail: row.detail });
    assert.equal(runtime.areas.length, rows);
  });
}

test("release_area of the house box names its home plot, and releasing that plot gives the box back", async () => {
  const runtime = withHomePlot();
  await runStep({ skill: "release_area", area: 20 }, contextFor(runtime, { self: "Ayla" }));
  assert.equal(runtime.areas.length, 2, "the box is kept by the refusal");
  const named = await release(runtime);
  assert.deepEqual(named, { status: "done", detail: "released the home plot #1 and its 1 built box" });
  assert.deepEqual(runtime.areas, []);
});

const houseAt = (dimension: string) => ({ size: "small" as const, style: "medieval", door: HOME_DOOR, facing: "north" as const, materials: {}, dimension });
const homeRecord = (dimension: string) => ({ name: "home", door: HOME_DOOR, facing: "north" as const, dimension, min: { x: -3, y: 63, z: 1 }, max: { x: 3, y: 69, z: 8 }, house: houseAt(dimension) });
const unfinishedAt = (dimension: string) => ({ unfinished: { kind: "small medieval house", site: { door: HOME_DOOR, facing: "north" as const }, owner: "Ayla", dimension, part: 1 } });

// Each way the bot knows a house: the door of one in the plot, in the plot's dimension, keeps the plot.
const HOUSE_CASES = [
  { name: "the home's", context: (dimension: string) => ({ home: () => homeRecord(dimension) }), detail: "area #1 holds your house (door at x=0 y=64 z=2): its home plot stays with it; a farm or a pen goes beside it" },
  { name: "an own", context: (dimension: string) => ({ ownHouses: () => [{ name: "the house you built", detail: "a house", own: true, house: houseAt(dimension) }] }), detail: "area #1 holds your house (door at x=0 y=64 z=2): its home plot stays with it; a farm or a pen goes beside it" },
  { name: "an unfinished", context: (dimension: string) => ({ building: unfinishedAt(dimension) }), detail: "area #1 holds your unfinished small medieval house (door at x=0 y=64 z=2): build it there with those coordinates to finish it" },
] as const;

for (const row of HOUSE_CASES) {
  test(`release_area keeps a home plot with ${row.name} house in it`, async () => {
    const runtime = withHomePlot();
    assert.deepEqual(await release(runtime, row.context("overworld")), { status: "failed", detail: row.detail });
    assert.equal(runtime.areas.length, 2);
  });

  test(`release_area gives the plot back when ${row.name} house's door is of another dimension`, async () => {
    const runtime = withHomePlot();
    assert.equal((await release(runtime, row.context("the_nether"))).status, "done");
    assert.deepEqual(runtime.areas, []);
  });
}

// A house no note names (its place was pushed out of memory), or a cell that cannot be read: the plot stays.
const UNCHECKED_CASES: ReadonlyArray<{ name: string; arrange: (runtime: FakeRuntime) => void; detail: string }> = [
  {
    name: "a standing door at its middle that no note names",
    arrange: (runtime) => { runtime.world.set("0,64,2", "oak_door"); },
    detail: "area #1 has a door at its middle (x=0 y=64 z=2): a house stands there, and its home plot stays with it; a farm or a pen goes beside it",
  },
  {
    name: "a middle that is not loaded",
    arrange: (runtime) => { runtime.unloadedCells.add("0,64,2"); },
    detail: "area #1 cannot be checked from here: its middle (x=0 y=64 z=2) is not loaded; go there first, then release it",
  },
  {
    name: "the bot in another dimension",
    arrange: (runtime) => { runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" }; },
    detail: "area #1 cannot be checked from here: its middle (x=0 y=64 z=2) is in overworld; go there first, then release it",
  },
];

test("release_area over an unfinished free house says the \"as\" its step needs to finish it", async () => {
  const unfinished = { ...unfinishedAt("overworld").unfinished, as: "free" as const };
  const result = await release(withHomePlot(), { building: { unfinished } });
  assert.equal(result.status === "failed" ? result.detail : result.status, 'area #1 holds your unfinished small medieval house (door at x=0 y=64 z=2): build it there with those coordinates and "as":"free" to finish it');
});

for (const row of UNCHECKED_CASES) {
  test(`release_area keeps a home plot with ${row.name}`, async () => {
    const runtime = withHomePlot();
    row.arrange(runtime);
    assert.deepEqual(await release(runtime), { status: "failed", detail: row.detail });
    assert.equal(runtime.areas.length, 2);
  });
}

test("release_area of another member's village row is refused and removes nothing: it stays protected", async () => {
  const runtime = new FakeRuntime();
  const dirksHome: ProtectedArea = { regionId: 5, label: "Dirk's home", owner: "Dirk", min: { x: 20, y: 64, z: -10 }, max: { x: 40, y: 80, z: 10 }, plot: { kind: "home", centre: { x: 21, y: 64, z: 0 } }, landId: 5, village: true };
  runtime.areas.push(dirksHome);
  const result = await runStep({ skill: "release_area", area: 5 }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, 'that is a house or farm of "Dirk" on your shared land: it stays protected');
  assert.equal(runtime.areas.length, 1);
  assert.equal(runtime.submitted.some((call) => call.tool === "unprotect_region"), false);
});

test("release_area of a village row quotes its owner's name in the refusal, whatever the name holds", async () => {
  const runtime = new FakeRuntime();
  const owner = 'Dirk", 0 0 0) and "x';
  runtime.areas.push({ regionId: 5, label: "home", owner, min: { x: 20, y: 64, z: -10 }, max: { x: 40, y: 80, z: 10 }, plot: { kind: "home", centre: { x: 21, y: 64, z: 0 } }, landId: 5, village: true });
  const result = await runStep({ skill: "release_area", area: 5 }, aylaContext(runtime));
  assert.deepEqual(result, { status: "failed", detail: `that is a house or farm of ${JSON.stringify(owner)} on your shared land: it stays protected` });
});

test("release_area of an unknown area answers REGION_NOT_FOUND", async () => {
  const result = await runStep({ skill: "release_area", area: 99 }, aylaContext(new FakeRuntime()));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /REGION_NOT_FOUND/u);
});

test("protect_area for a player not in view answers why, and makes no plot", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^cannot see Tom to protect the area around them:/u);
  assert.equal(runtime.plotRequests.length, 0);
});

// Tom's row over his cell that does not protect him here: a plot in another dimension, a plain box (no plot, no land) in this one.
const NOT_PROTECTING_ROWS: ReadonlyArray<{ name: string; area: ProtectedArea }> = [
  {
    name: "protect_area for Tom is not already protected by a plot of his in another dimension",
    area: { regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 0, y: 54, z: -14 }, max: { x: 20, y: 74, z: 6 }, plot: { kind: "home", centre: { x: 10, y: 64, z: -4 } }, landId: null, dimension: "the_nether" },
  },
  {
    name: "protect_area for Tom is not already protected by a plain box of his (no plot) over his cell",
    area: { regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 0, y: 54, z: -14 }, max: { x: 20, y: 74, z: 6 } },
  },
];

for (const row of NOT_PROTECTING_ROWS) {
  test(row.name, async () => {
    const runtime = withTomInView(new FakeRuntime());
    runtime.areas.push(row.area);
    const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
    assert.equal(result.status, "done");
    assert.equal(runtime.plotRequests.length, 1, "a new home plot is asked for: the row is no plot of his here");
  });
}

test("protect_area for Tom with his own plot beside where he stands answers already protected", async () => {
  const runtime = withTomInView(new FakeRuntime());
  runtime.areas.push({ regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 12, y: 54, z: -10 }, max: { x: 30, y: 74, z: 10 }, plot: { kind: "home", centre: { x: 21, y: 64, z: 0 } }, landId: null });
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(result.detail, "Tom's home is already protected as #1");
  assert.equal(runtime.areas.length, 1, "no plot is made");
});

test("protect_area for Tom inside another owner's plot, or refused as an overlap, asks Tom to stand in their home, away from the blocking plot #1", async () => {
  const blocking = { regionId: 1, label: "Ayla's home", owner: "Ayla", min: { x: -10, y: 54, z: -10 }, max: { x: 10, y: 74, z: 10 }, plot: { kind: "home" as const, centre: { x: 0, y: 64, z: 0 } }, landId: null };
  const inside = withTomInView(new FakeRuntime());
  inside.areas.push(blocking);
  const overlap = withTomInView(new FakeRuntime());
  overlap.areas.push(blocking);
  // The stub's text is not a store text: the blocking plot is read from its row (#1), never from this refusal.
  overlap.protectPlot = async () => ({ status: "failed", error: "[PLOT_OVERLAP] the box touches a plot of another player" });
  for (const runtime of [inside, overlap]) {
    const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
    assert.equal(result.status, "failed");
    assert.equal(result.detail, "ask Tom to stand in their home, away from #1");
    assert.equal(runtime.areas.length, 1);
  }
});

// Tom stands at x 18, outside the blocking plot (x -10..10) whose 21 x 21 box his home would overlap: he cannot be asked into it.
function tomOutsideBlocking(owner: string): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, players: [{ username: "Tom", position: { x: 18.5, y: 64, z: 0.5 } }] };
  runtime.areas.push({ regionId: 1, label: `${owner}'s home`, owner, min: { x: -10, y: 54, z: -10 }, max: { x: 10, y: 74, z: 10 }, plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null });
  return runtime;
}

const TOO_CLOSE_CASES = [
  // The bot's model reads it: "your" is the bot, so the home is named by its player.
  { name: "the bot's own plot: names Tom's home and that plot, and protects nothing", owner: "Ayla", detail: "Tom's home is too close to #1 \"Ayla's home\" (yours) for a plot of its own: nothing was protected, tell Tom so" },
  { name: "another owner's plot: names that plot and its owner, and protects nothing", owner: "Bob", detail: "Tom's home is too close to #1 \"Bob's home\" (owned by Bob) for a plot of its own: nothing was protected, tell Tom so" },
];

for (const row of TOO_CLOSE_CASES) {
  test(`protect_area for Tom outside a plot that his home would overlap ${row.name}`, async () => {
    const runtime = tomOutsideBlocking(row.owner);
    const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
    assert.deepEqual(result, { status: "failed", detail: row.detail });
    assert.equal(runtime.areas.length, 1, "no plot is stored");
  });
}

test("protect_area's success detail quotes the label as #id \"label\" and keeps the player bare (plan 2026-12-27-fix-steering-text Task 2b)", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's \"big\" home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(result.detail, "protected Tom's home as #1 \"Tom's \\\"big\\\" home\" (a plot around 10 64 -4): I will not dig or place blocks there");
});

test("protect_area for Tom refused by the land limit names the store's refusal", async () => {
  const runtime = withTomInView(new FakeRuntime());
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^\[LAND_LIMIT_REACHED\]/u);
  assert.equal(runtime.areas.length, 0);
});

const SHEEP_PEN: KnownPen = {
  state: "ready",
  box: { min: { x: 30, y: 63, z: 0 }, max: { x: 34, y: 67, z: 4 } },
  gate: { x: 30, y: 64, z: 2 },
  facing: "east",
  size: 5,
  dimension: "minecraft:overworld",
  madeAt: "t0",
  homeDoor: { x: 0, y: 64, z: 0 },
  regionId: 9,
  animal: "sheep",
};

test("release_area of a farm plot with a sheep pen known names no pen as its owner, and gives no release step", async () => {
  const runtime = new FakeRuntime();
  runtime.areas.push({ regionId: 5, label: "farm", owner: "Ayla", min: { x: -6, y: 60, z: -6 }, max: { x: 6, y: 74, z: 6 }, plot: { kind: "farm", centre: { x: 0, y: 64, z: 0 } }, landId: null });
  const result = await runStep({ skill: "release_area", area: 5 }, contextFor(runtime, { self: "Ayla", pens: () => [SHEEP_PEN] }));
  assert.equal(result.status, "failed");
  assert.match(result.detail, /^area #5 is your farm's plot and none of your pens: it is given back with its build, never on its own; your pens: /u);
  assert.match(result.detail, /your sheep pen at gate /u);
  assert.doesNotMatch(result.detail, /do:/u);
});
