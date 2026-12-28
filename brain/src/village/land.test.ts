import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import type { Plot } from "../land/plots.ts";
import { homeLand, ownPlots } from "../land/plots.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { villageRowsSeenBy } from "../testing-land.ts";
import { landBoxes, litPlots, memberHouses, onVillageLand, villageLand, villageMembers, warehousePlots, workedPlots, writeHouses, type HouseSeen, type LandWriter } from "./land.ts";
import { shrinkHomes, writeCard } from "./card.ts";
import { cardOf } from "./village-fixtures.test.ts";
import { wallLine } from "./wall-line.ts";

const DIM = "minecraft:overworld";
const HOST_DOOR: Position = { x: 0, y: 64, z: 0 };

/** The host's home plot at the origin, as the fake stores it (its id is the first region's). */
function hostHome(): Plot {
  const box = plotBox("home", HOST_DOOR);
  return { regionId: 1, kind: "home", centre: HOST_DOOR, landId: 1, min: box.min, max: box.max };
}

/** A claim of `owner` whose house has `door` (its box, `min` to `max`, the house as built). */
function claim(owner: string, door: Position | undefined, dimension = DIM): SignClaimFact {
  return {
    owner, kind: "structure", pending: false, dimension,
    min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 }, sign: { x: 20, y: 65, z: 0 }, lines: [],
    ...(door !== undefined && { door }),
  };
}

/** A stored row for a plot of `kind` at `centre` (box from the rule), owned by `owner`. */
function plotRow(regionId: number, kind: PlotKind, centre: Position, owner: string, extra: { readonly landId?: number; readonly village?: true } = {}): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: extra.landId ?? regionId, dimension: DIM, ...(extra.village === true && { village: true }) };
}

/** A writer over `runtime`, its rows a copy of the runtime's as they stand now (what the brain holds beside the store). */
function writerOf(runtime: FakeRuntime, notes: string[] = [], dimension = DIM): LandWriter {
  return { runtime, areas: [...runtime.areas], self: "self", dimension, log: (line) => notes.push(line) };
}

test("memberHouses: a claim's home plot is a house when it touches or overlaps the host's land by PLOT_CONTACT (4) blocks of side, and no other claim is", () => {
  // Each row: the case, the claims, the owners of the houses found. The boundary rows are 4 (in) and 3 or one block off (out).
  const cases: Array<[string, ReturnType<typeof claim>[], string[]]> = [
    ["touches the host's land along 21 blocks", [claim("Dirk", { x: 21, y: 64, z: 0 })], ["Dirk"]],
    ["shares exactly PLOT_CONTACT (4) blocks of side", [claim("Dirk", { x: 21, y: 64, z: 17 })], ["Dirk"]],
    ["shares 3 blocks of side (one short of PLOT_CONTACT)", [claim("Dirk", { x: 21, y: 64, z: 18 })], []],
    ["is one block short of the host's land", [claim("Dirk", { x: 22, y: 64, z: 0 })], []],
    ["overlaps the host's land", [claim("Dirk", { x: 15, y: 64, z: 0 })], ["Dirk"]],
    ["has no door", [claim("Dirk", undefined)], []],
    ["is the bot's own name, in any case", [claim("self", { x: 21, y: 64, z: 0 }), claim("SELF", { x: 21, y: 64, z: 0 })], []],
    ["is in another dimension", [claim("Dirk", { x: 21, y: 64, z: 0 }, "minecraft:the_nether")], []],
  ];
  for (const [name, claims, owners] of cases) {
    assert.deepEqual(memberHouses({ land: [hostHome()], claims, self: "self", dimension: DIM, warehouses: [] }).map((house) => house.owner), owners, `a claim that ${name}`);
  }
});

test("memberHouses: a claim whose door lies in a warehouse plot, the bot's own or a village one, gives no house (S3 D2)", () => {
  // The claim's home plot touches the host's land; its door (21, 0) is inside a warehouse row of 13 blocks centred on it, or
  // outside one centred at 28 (x 22..34). The boxes are read from the rows, as the callers read them (`warehousePlots`).
  const claims = [claim("Dirk", { x: 21, y: 64, z: 0 })];
  const warehouseAt = (owner: string, centre: Position, village: true | undefined): ProtectedArea[] => [plotRow(2, "warehouse", centre, owner, { village })];
  for (const [owner, village] of [["self", undefined], ["Ayla", true]] as const) {
    const inWarehouse = memberHouses({ land: [hostHome()], claims, self: "self", dimension: DIM, warehouses: warehousePlots(warehouseAt(owner, { x: 21, y: 64, z: 0 }, village), DIM) });
    assert.deepEqual(inWarehouse.map((house) => house.owner), [], `a door inside the warehouse row of ${owner} is no house`);
  }
  const beside = memberHouses({ land: [hostHome()], claims, self: "self", dimension: DIM, warehouses: warehousePlots(warehouseAt("Ayla", { x: 28, y: 64, z: 0 }, true), DIM) });
  assert.deepEqual(beside.map((house) => house.owner), ["Dirk"], "a door beside the warehouse row is still a house");
});

test("writeHouses: a house touching the land gets a home plot flagged village", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const houses: HouseSeen[] = [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }];
  const outcome = await writeHouses(writer, houses);
  assert.deepEqual(outcome.map((entry) => entry.written), ["plot"]);
  const stored = writer.areas.find((area) => area.owner === "Dirk");
  assert.equal(stored?.village, true);
  assert.deepEqual(stored?.plot, { kind: "home", centre: { x: 21, y: 64, z: 0 } });
});

test("writeHouses: a member's small home, 5 x 5 as seen, gets the 21 x 21 home plot, not the 9 x 9 one its owner holds (the join of main's small homes and the village land)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const door = { x: 21, y: 64, z: 0 };
  const small: HouseSeen = { owner: "Dirk", door, min: { x: 19, y: 64, z: 0 }, max: { x: 23, y: 67, z: 4 } };
  assert.deepEqual((await writeHouses(writer, [small])).map((entry) => entry.written), ["plot"]);
  const stored = writer.areas.find((area) => area.owner === "Dirk");
  assert.deepEqual([stored?.min.x, stored?.max.x, stored?.min.z, stored?.max.z], [11, 31, -10, 10]);
  assert.equal(runtime.plotRequests.at(-1)?.small, undefined);
});

test("writeHouses: a house whose home plot overlaps any row is written as its claim box, flagged village", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  await runtime.protectRegion({ min: { x: 25, y: 64, z: -2 }, max: { x: 26, y: 70, z: 2 }, owner: "Ayla", label: "box", reason: "test" });
  const writer = writerOf(runtime);
  const house: HouseSeen = { owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } };
  const outcome = await writeHouses(writer, [house]);
  assert.deepEqual(outcome.map((entry) => entry.written), ["box"]);
  const stored = writer.areas.find((area) => area.owner === "Dirk");
  assert.equal(stored?.plot, undefined);
  assert.equal(stored?.village, true);
  assert.deepEqual(stored?.min, house.min);
  assert.deepEqual(stored?.max, house.max);
});

test("writeHouses: a claim box is written cut clear of the bot's own land, once, and not at all for a door on it (review 2026-12-28 B1)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR }); // the host's plot, x -10..10
  const notes: string[] = [];
  const writer = writerOf(runtime, notes);
  const boxes = () => writer.areas.filter((area) => area.owner === "Dirk").map((area) => [area.min.x, area.max.x]);
  // An unclosed house 14 east: its area claim reaches x 6..24, over the host's plot.
  const house: HouseSeen = { owner: "Dirk", door: { x: 14, y: 64, z: 0 }, min: { x: 6, y: 55, z: -9 }, max: { x: 24, y: 73, z: 9 } };
  // A box stored over the host's plot before is given back for the cut one.
  await runtime.protectRegion({ min: house.min, max: house.max, owner: "Dirk", label: "house of Dirk", reason: "test", village: true });
  writer.areas.push(runtime.areas.at(-1)!);

  assert.deepEqual((await writeHouses(writer, [house])).map((entry) => entry.written), ["box"]);
  assert.deepEqual(boxes(), [[11, 24]]);
  const calls = runtime.submitted.length;
  assert.deepEqual((await writeHouses(writer, [house])).map((entry) => entry.written), ["kept"]);
  assert.equal(runtime.submitted.length, calls, "a second status writes nothing");

  const onMine: HouseSeen = { owner: "Ayla", door: { x: 4, y: 64, z: 0 }, min: { x: -5, y: 55, z: -9 }, max: { x: 13, y: 73, z: 9 } };
  await runtime.protectRegion({ min: onMine.min, max: onMine.max, owner: "Ayla", label: "house of Ayla", reason: "test", village: true });
  writer.areas.push(runtime.areas.at(-1)!);
  assert.deepEqual((await writeHouses(writer, [onMine])).map((entry) => entry.written), ["refused"]);
  assert.equal(writer.areas.some((area) => area.owner === "Ayla"), false);
  assert.match(notes.at(-1)!, /Ayla's house at .* is refused: its door is on your own land/);
});

test("writeHouses: a house over or under the host's own plot, sharing no block or some rows, is kept as a box clear of it (review 2026-12-28 F1)", async () => {
  // The host's plot: rows 60..74 over x -10..10. `rows`: the heights kept, none cut from the columns.
  const cases = [
    { name: "on a hill", door: { x: 6, y: 90, z: 0 }, min: { x: 2, y: 89, z: -4 }, max: { x: 10, y: 95, z: 4 }, rows: [89, 95] },
    { name: "partly at the plot's heights", door: { x: 6, y: 76, z: 0 }, min: { x: 2, y: 72, z: -4 }, max: { x: 10, y: 81, z: 4 }, rows: [75, 81] },
    { name: "under it", door: { x: 6, y: 56, z: 0 }, min: { x: 2, y: 55, z: -4 }, max: { x: 10, y: 62, z: 4 }, rows: [55, 59] },
  ];
  for (const { name, rows, ...house } of cases) {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: HOST_DOOR });
    const notes: string[] = [];
    const writer = writerOf(runtime, notes);
    assert.deepEqual((await writeHouses(writer, [{ owner: "Dirk", ...house }])).map((entry) => entry.written), ["box"], `${name}: ${notes.join("\n")}`);
    const stored = writer.areas.find((area) => area.owner === "Dirk")!;
    assert.deepEqual([stored.min.x, stored.max.x, stored.min.y, stored.max.y], [2, 10, ...rows], name);
    assert.deepEqual((await writeHouses(writer, [{ owner: "Dirk", ...house }])).map((entry) => entry.written), ["kept"], name);
  }
});

test("writeHouses: a box of the bot's own stored after a member's house box neither rewrites nor cuts it; one stored before cuts it (review 2026-12-28 F3)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR }); // the host's plot, x -10..10
  const house: HouseSeen = { owner: "Dirk", door: { x: 14, y: 64, z: 0 }, min: { x: 11, y: 63, z: -4 }, max: { x: 18, y: 68, z: 4 } };
  const ownBox = async (minX: number) => {
    await runtime.protectRegion({ min: { x: minX, y: 60, z: -2 }, max: { x: minX + 4, y: 66, z: 2 }, label: "stone wall", reason: "test" });
  };
  const written = async (seen: HouseSeen) => {
    const writer = writerOf(runtime);
    const [outcome] = await writeHouses(writer, [seen]);
    return [outcome?.written, ...writer.areas.filter((area) => area.owner === "Dirk").map((area) => `${area.min.x} ${area.max.x}`)];
  };
  assert.deepEqual(await written(house), ["box", "11 18"]);
  await ownBox(16);
  assert.deepEqual(await written(house), ["kept", "11 18"]);
  // The room grew: the new box is cut by what was older than the row it replaces.
  assert.deepEqual(await written({ ...house, max: { x: 19, y: 68, z: 4 } }), ["box", "11 19"]);
  // A house not stored yet is cut by every box of the bot's own.
  await runtime.protectRegion({ min: { x: 17, y: 90, z: -2 }, max: { x: 20, y: 96, z: 2 }, label: "tower", reason: "test" });
  const newcomer = writerOf(runtime);
  await writeHouses(newcomer, [{ owner: "Mia", door: { x: 14, y: 92, z: 0 }, min: { x: 11, y: 91, z: -4 }, max: { x: 18, y: 95, z: 4 } }]);
  assert.deepEqual(newcomer.areas.filter((area) => area.owner === "Mia").map((area) => [area.min.x, area.max.x]), [[11, 16]]);
});

test("writeHouses: a refused house is logged once per reason, however often the claims are refreshed", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const notes: string[] = [];
  const onMine: HouseSeen = { owner: "Ayla", door: { x: 4, y: 64, z: 0 }, min: { x: -5, y: 55, z: -9 }, max: { x: 13, y: 73, z: 9 } };
  // Each refresh of the claims writes with a writer of its own over the same runtime.
  const refresh = async (): Promise<void> => {
    assert.deepEqual((await writeHouses(writerOf(runtime, notes), [onMine])).map((entry) => entry.written), ["refused"]);
  };
  await refresh();
  await refresh();
  assert.equal(notes.length, 1, notes.join("\n"));

  // Another reason for the same house is news: a row held at the door that the store does not release.
  await runtime.protectRegion({ min: onMine.min, max: onMine.max, owner: "Ayla", label: "house of Ayla", reason: "test", village: true });
  runtime.unprotectRegion = async () => ({ status: "failed", error: "the store is busy" });
  await refresh();
  await refresh();
  assert.equal(notes.length, 2, notes.join("\n"));
  assert.match(notes.at(-1)!, /Ayla's house at .* is refused: the store is busy/);
});

test("writeHouses: the bot's own loose box in a house's home plot does not keep the house from its home plot", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  await runtime.protectRegion({ min: { x: 25, y: 64, z: -2 }, max: { x: 26, y: 70, z: 2 }, label: "stone wall", reason: "test" });
  const writer = writerOf(runtime);
  const house: HouseSeen = { owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } };
  assert.deepEqual((await writeHouses(writer, [house])).map((entry) => entry.written), ["plot"]);
  assert.equal(writer.areas.filter((area) => area.label === "stone wall").length, 1, "the box stays");
});

test("shrinkHomes: the bot's own loose box in a small home's plot does not keep the member's house box large", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 21, y: 64, z: 0 };
  await runtime.protectRegion({ min: { x: 14, y: 64, z: -9 }, max: { x: 28, y: 68, z: 9 }, owner: "Dirk", label: "house of Dirk", reason: "test", village: true });
  await runtime.protectRegion({ min: { x: 24, y: 64, z: -2 }, max: { x: 26, y: 70, z: 2 }, label: "stone wall", reason: "test" });
  await shrinkHomes(writerOf(runtime), cardOf("Dirk", { door, small: true }));
  const home = runtime.areas.find((area) => area.owner === "Dirk");
  assert.deepEqual([home?.plot?.kind, home?.min.x, home?.max.x], ["home", 17, 25]);
});

/** A member's farm or pen east of the host's home, under the square of a house with its door at x 21. */
const toldPen = (owner: string) => plotRow(9, "pen", { x: 30, y: 64, z: 0 }, owner, { village: true });

test("writeHouses: a member's house beside another's told pen is a home plot with its full square; beside the bot's own pen it is the claim's box", async () => {
  for (const [owner, written] of [["Ayla", "plot"], ["self", "box"]] as const) {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: HOST_DOOR });
    runtime.areas.push(toldPen(owner));
    const outcome = await writeHouses(writerOf(runtime), [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
    assert.deepEqual(outcome.map((entry) => entry.written), [written], `${owner}'s pen`);
  }
});

test("shrinkHomes: another member's pen in a small home's plot does not keep the member's house box large", async () => {
  const runtime = new FakeRuntime();
  const door = { x: 21, y: 64, z: 0 };
  await runtime.protectRegion({ min: { x: 14, y: 64, z: -9 }, max: { x: 28, y: 68, z: 9 }, owner: "Dirk", label: "house of Dirk", reason: "test", village: true });
  runtime.areas.push(toldPen("Ayla"));
  await shrinkHomes(writerOf(runtime), cardOf("Dirk", { door, small: true }));
  const home = runtime.areas.find((area) => area.owner === "Dirk");
  assert.deepEqual([home?.plot?.kind, home?.min.x, home?.max.x], ["home", 17, 25]);
});

test("writeHouses: a second call writes nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const houses: HouseSeen[] = [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }];
  await writeHouses(writer, houses);
  const submitted = runtime.submitted.length;
  const again = await writeHouses(writer, houses);
  assert.deepEqual(again.map((entry) => entry.written), ["kept"]);
  assert.equal(runtime.submitted.length, submitted);
});

test("writeHouses: the same door under another owner replaces the row, and no other row goes", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const door = { x: 21, y: 64, z: 0 };
  await writeHouses(writer, [{ owner: "Dirk", door, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
  const replaced = await writeHouses(writer, [{ owner: "Ayla", door, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
  assert.deepEqual(replaced.map((entry) => entry.written), ["plot"]);
  const atDoor = writer.areas.filter((area) => area.plot?.centre !== undefined && area.plot.kind === "home" && area.plot.centre.x === door.x);
  assert.deepEqual(atDoor.map((area) => area.owner), ["Ayla"]);
  assert.equal(writer.areas.filter((area) => area.owner === "self" && area.plot?.kind === "home").length, 1);
});

test("writeHouses: a row already gone from the list when its release answers takes no other row with it", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const house = { door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } };
  await writeHouses(writer, [{ owner: "Dirk", ...house }]);
  await runtime.protectRegion({ min: { x: 60, y: 64, z: 60 }, max: { x: 62, y: 70, z: 62 }, owner: "Ayla", label: "last box", reason: "test" });
  writer.areas.splice(0, writer.areas.length, ...runtime.areas);
  const release = runtime.unprotectRegion.bind(runtime);
  runtime.unprotectRegion = async (regionId) => {
    const outcome = await release(regionId);
    // The brain's read of its rows lands while the release is out: the released row has left the list already.
    writer.areas.splice(0, writer.areas.length, ...runtime.areas);
    return outcome;
  };
  await writeHouses(writer, [{ owner: "Ayla", ...house }]);
  assert.ok(writer.areas.some((area) => area.label === "last box"), "the last row of the list stays");
});

test("writeHouses: a member's house over a seen home of the same door is written as a plot and the row is told: not kept, not seen", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const door = { x: 21, y: 64, z: 0 };
  runtime.areas.push({ ...plotRow(9, "home", door, "Ayla"), seen: true });
  const writer = writerOf(runtime);
  const outcome = await writeHouses(writer, [{ owner: "Ayla", door, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
  assert.deepEqual(outcome.map((entry) => entry.written), ["plot"]);
  const row = runtime.areas.find((area) => area.regionId === 9);
  assert.equal(row?.seen, undefined);
  assert.equal(row?.village, true);
});

test("writeHouses: a seen box of another owner that overlaps the house's home plot does not make it a box", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  runtime.areas.push({ regionId: 9, label: "seen box", owner: "Dirk", min: { x: 30, y: 64, z: -1 }, max: { x: 32, y: 67, z: 1 }, landId: 9, dimension: DIM, seen: true });
  const writer = writerOf(runtime);
  const outcome = await writeHouses(writer, [{ owner: "Ayla", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
  assert.deepEqual(outcome.map((entry) => entry.written), ["plot"]);
});

test("writeHouses: the same door with a changed box replaces the plain row with the new box", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  await runtime.protectRegion({ min: { x: 25, y: 64, z: -2 }, max: { x: 26, y: 70, z: 2 }, owner: "Ayla", label: "box", reason: "test" });
  const writer = writerOf(runtime);
  const door = { x: 21, y: 64, z: 0 };
  await writeHouses(writer, [{ owner: "Dirk", door, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } }]);
  const moved = { x: 19, y: 64, z: -1 };
  const replaced = await writeHouses(writer, [{ owner: "Dirk", door, min: moved, max: { x: 25, y: 67, z: 1 } }]);
  assert.deepEqual(replaced.map((entry) => entry.written), ["box"]);
  const dirk = writer.areas.filter((area) => area.owner === "Dirk");
  assert.equal(dirk.length, 1);
  assert.deepEqual(dirk[0]?.min, moved);
});

// The zone pass stored Dirk's house as a seen box, and Dirk's home plot clashes with the bot's own pen: the box is told over it.
for (const [what, max] of [["the same box", { x: 22, y: 67, z: 1 }], ["a box it overlaps", { x: 22, y: 67, z: 2 }]] as const) {
  test(`writeHouses: a member's house box over a seen row of ${what} is told: one village row, not seen, and the next call writes nothing`, async () => {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: HOST_DOOR });
    const min = { x: 20, y: 64, z: -1 };
    runtime.areas.push(toldPen("self"), { regionId: 40, label: "seen box", owner: "Dirk", min, max: { x: 22, y: 67, z: 1 }, landId: null, dimension: DIM, seen: true });
    const writer = writerOf(runtime);
    const houses: HouseSeen[] = [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min, max }];
    assert.deepEqual((await writeHouses(writer, houses)).map((entry) => entry.written), ["box"]);
    const dirk = runtime.areas.filter((area) => area.owner === "Dirk");
    assert.deepEqual(dirk.map((area) => [area.min, area.max, area.seen, area.village]), [[min, max, undefined, true]]);
    const sent = runtime.submitted.length;
    assert.deepEqual((await writeHouses(writerOf(runtime), houses)).map((entry) => entry.written), ["kept"]);
    assert.equal(runtime.submitted.length, sent);
  });
}

/** A house of `owner` whose box is the cube around its door (one block out on x and z), so the box holds the door. */
function houseOf(owner: string, door: Position): HouseSeen {
  return { owner, door, min: { x: door.x - 1, y: 64, z: door.z - 1 }, max: { x: door.x + 1, y: 67, z: door.z + 1 } };
}

test("writeHouses P1: two houses 8 blocks apart keep both rows over three passes, and no row is released", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const houses = [houseOf("Dirk", { x: 21, y: 64, z: 0 }), houseOf("Nyx", { x: 21, y: 64, z: 8 })];
  assert.deepEqual((await writeHouses(writer, houses)).map((entry) => entry.written), ["plot", "box"]);
  for (let pass = 0; pass < 2; pass++) assert.deepEqual((await writeHouses(writer, houses)).map((entry) => entry.written), ["kept", "kept"]);
  assert.equal(runtime.submitted.some((entry) => entry.tool === "unprotect_region"), false);
  assert.deepEqual(writer.areas.filter((area) => area.village === true).map((area) => area.owner).sort(), ["Dirk", "Nyx"]);
});

test("writeHouses P2: a house at another door keeps the village row of a house written by writeCard", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  await writeCard(writer, cardOf("Dirk", { door: { x: 21, y: 64, z: 0 } }));
  const outcome = await writeHouses(writer, [houseOf("Nyx", { x: 27, y: 64, z: 0 })]);
  assert.deepEqual(outcome.map((entry) => entry.written), ["box"]);
  assert.equal(writer.areas.filter((area) => area.owner === "Dirk" && area.village === true).length, 1);
  assert.equal(runtime.submitted.some((entry) => entry.tool === "unprotect_region"), false);
});

test("writeHouses P3: a claim box of another member is not released by a house at another door", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  await runtime.protectRegion({ min: { x: 25, y: 64, z: -2 }, max: { x: 26, y: 70, z: 2 }, owner: "Ayla", label: "box", reason: "test" });
  const writer = writerOf(runtime);
  assert.deepEqual((await writeHouses(writer, [houseOf("Dirk", { x: 21, y: 64, z: 0 })])).map((entry) => entry.written), ["box"]);
  assert.deepEqual((await writeHouses(writer, [houseOf("Nyx", { x: -21, y: 64, z: 0 })])).map((entry) => entry.written), ["plot"]);
  assert.deepEqual((await writeHouses(writer, [houseOf("Dirk", { x: 21, y: 64, z: 0 })])).map((entry) => entry.written), ["kept"]);
  assert.equal(runtime.submitted.some((entry) => entry.tool === "unprotect_region"), false);
});

test("writeHouses: a house listed twice in one call is written once, the second time kept, and releases nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const dirk: HouseSeen = { owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } };
  const outcome = await writeHouses(writer, [dirk, dirk]);
  assert.deepEqual(outcome.map((entry) => entry.written), ["plot", "kept"]);
  assert.equal(runtime.submitted.some((entry) => entry.tool === "unprotect_region"), false);
});

test("writeCard: in another dimension the card is kept and no row is written", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime, [], "minecraft:the_nether");
  const card = cardOf("Dirk", { plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Dirk" }] });
  const submitted = runtime.submitted.length;
  assert.equal(await writeCard(writer, card), "kept");
  assert.equal(runtime.submitted.length, submitted);
});

test("writeCard: each plot and house is written under its own owner", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  // A card lists the village farms of members other than its sender: the farm here is a third member's.
  const card = cardOf("Dirk", { houses: [{ owner: "Ayla", door: { x: -21, y: 64, z: 0 } }], plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Tom" }] });
  assert.equal(await writeCard(writer, card), "written");
  assert.deepEqual(writer.areas.filter((area) => area.village === true).map((area) => area.owner).sort(), ["Ayla", "Tom"]);
});

test("writeCard: the card's home is written under its owner before its plots, so a farm touching only that home is written", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const card = cardOf("Dirk", { door: { x: 21, y: 64, z: 0 }, plots: [{ kind: "farm", centre: { x: 38, y: 64, z: 0 }, owner: "Dirk" }] });
  assert.equal(await writeCard(writer, card), "written");
  assert.deepEqual(writer.areas.filter((area) => area.owner === "Dirk" && area.village === true).map((area) => area.plot?.kind).sort(), ["farm", "home"]);
});

test("writeCard: a temporary home is not written, its farm is", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const card = cardOf("Dirk", { door: { x: 21, y: 64, z: 0 }, temporary: true, plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Dirk" }] });
  assert.equal(await writeCard(writer, card), "written");
  assert.deepEqual(runtime.plotRequests.map((request) => request.kind), ["farm"]);
  assert.deepEqual(writer.areas.filter((area) => area.owner === "Dirk" && area.village === true).map((area) => area.plot?.kind), ["farm"]);
});

test("writeCard: plots are tried again until a pass adds none, so a farm touching a farm of the same card is written", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const card = cardOf("Dirk", {
    plots: [
      { kind: "farm", centre: { x: 0, y: 64, z: 30 }, owner: "Dirk" },
      { kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Dirk" },
    ],
  });
  await writeCard(writer, card);
  const farms = writer.areas.filter((area) => area.plot?.kind === "farm" && area.owner === "Dirk");
  assert.equal(farms.length, 2);
  assert.equal(runtime.plotRequests.length, 2, "the far farm is asked once it touches, in the second pass");
});

// A farm at x -13 shares 4 blocks of side with the host's home, one block further 3: the store's least contact and one short of it.
for (const [shared, x, asked] of [[4, -13, 1], [3, -14, 0]] as const) {
  test(`writeCard: a farm sharing ${shared} blocks of side with the land is ${asked === 1 ? "asked and written" : "not asked"}`, async () => {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: HOST_DOOR });
    const card = cardOf("Dirk", { plots: [{ kind: "farm", centre: { x, y: 64, z: 17 }, owner: "Dirk" }] });
    assert.equal(await writeCard(writerOf(runtime), card), asked === 1 ? "written" : "refused");
    assert.equal(runtime.plotRequests.length, asked);
  });
}

test("writeCard: a member's house held as its claim box is not asked again", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  runtime.areas.push({ regionId: 900, label: "house of Dirk", owner: "Dirk", min: { x: 18, y: 63, z: -3 }, max: { x: 24, y: 70, z: 3 }, dimension: "overworld", village: true });
  assert.equal(await writeCard(writerOf(runtime), cardOf("Dirk", { door: { x: 21, y: 64, z: 0 } })), "written");
  assert.equal(runtime.plotRequests.length, 0);
});

test("writeCard: a farm stored without the village flag is asked though it touches nothing, and becomes a village row", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const centre = { x: 0, y: 64, z: 80 };
  runtime.areas.push(plotRow(901, "farm", centre, "Dirk"));
  const writer = writerOf(runtime);
  assert.equal(await writeCard(writer, cardOf("Dirk", { plots: [{ kind: "farm", centre, owner: "Dirk" }] })), "written");
  assert.equal(writer.areas.find((area) => area.regionId === 901)?.village, true);
});

test("writeCard: a row the rule refuses is logged, and the others are written", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const notes: string[] = [];
  const writer = writerOf(runtime, notes);
  const card = cardOf("Ayla", {
    plots: [
      { kind: "farm", centre: { x: 0, y: 64, z: 80 }, owner: "Ayla" },
      { kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "Ayla" },
    ],
  });
  await writeCard(writer, card);
  assert.equal(writer.areas.filter((area) => area.owner === "Ayla" && area.plot?.kind === "farm").length, 1, "the farm the rule takes is written");
  assert.ok(notes.some((line) => line.includes("Ayla") && line.includes("refused")), notes.join("\n"));
});

test("writeCard: entries under the bot's own name are skipped", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const writer = writerOf(runtime);
  const card = cardOf("self", { door: { x: 22, y: 64, z: 0 }, houses: [{ owner: "SELF", door: { x: 21, y: 64, z: 0 } }], plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 }, owner: "self" }] });
  await writeCard(writer, card);
  assert.equal(runtime.plotRequests.length, 0);
});

/** Rows of a village that touches: the host's home and farm (own), a member's farm touching that farm (village), and a stranger's farm (no village flag) beside the home. */
function villageRows(): ProtectedArea[] {
  return [
    plotRow(1, "home", HOST_DOOR, "self"),
    plotRow(2, "farm", { x: 0, y: 64, z: 17 }, "self"),
    plotRow(3, "farm", { x: 0, y: 64, z: 30 }, "Dirk", { village: true, landId: 9 }),
    plotRow(4, "farm", { x: -17, y: 64, z: 0 }, "Ayla"),
  ];
}

test("villageLand: plots joined by 4 blocks to the home plot on the door, own and village, or sharing its land id", () => {
  const plots = villageLand(villageRows(), "self", DIM, HOST_DOOR);
  assert.deepEqual(plots.map((plot) => plot.regionId), [1, 2, 3]);
  assert.deepEqual(plots.map((plot) => plot.landId), [1, 2, 9]);
});

test("villageLand: a village farm sharing exactly PLOT_CONTACT (4) blocks of side with the home plot is joined", () => {
  const rows = [plotRow(1, "home", HOST_DOOR, "self"), plotRow(9, "farm", { x: 17, y: 64, z: 13 }, "Dirk", { village: true })];
  assert.deepEqual(villageLand(rows, "self", DIM, HOST_DOOR).map((plot) => plot.regionId), [1, 9]);
});

test("villageLand: a village farm sharing 3 blocks of side with the home plot (one short of PLOT_CONTACT) is not joined", () => {
  const rows = [plotRow(1, "home", HOST_DOOR, "self"), plotRow(9, "farm", { x: 17, y: 64, z: 14 }, "Dirk", { village: true })];
  assert.deepEqual(villageLand(rows, "self", DIM, HOST_DOOR).map((plot) => plot.regionId), [1]);
});

test("villageLand: a village plot sharing the land id of a joined plot is joined without touching it", () => {
  const rows = [plotRow(1, "home", HOST_DOOR, "self"), plotRow(9, "farm", { x: 0, y: 64, z: 60 }, "Dirk", { landId: 1, village: true })];
  assert.deepEqual(villageLand(rows, "self", DIM, HOST_DOOR).map((plot) => plot.regionId), [1, 9]);
});

test("villageLand: no home plot on the door means no land", () => {
  assert.deepEqual(villageLand(villageRows(), "self", DIM, { x: 500, y: 64, z: 500 }), []);
});

test("workedPlots: not moved and no village row, it is the own plots", () => {
  const areas = villageRows().filter((area) => area.owner === "self");
  assert.deepEqual(workedPlots(areas, "self", DIM, { door: HOST_DOOR }), ownPlots(areas, "self", DIM));
});

test("workedPlots: not moved, it is the own plots and the village plots", () => {
  const plots = workedPlots(villageRows(), "self", DIM, { door: HOST_DOOR });
  assert.deepEqual(plots.map((plot) => plot.regionId), [1, 2, 3]);
});

test("villageMembers: the distinct owners of the village homes and houses, never the bot nor a village farm's owner", () => {
  const box: ProtectedArea = { ...plotRow(5, "home", { x: 27, y: 64, z: 0 }, "Nyx", { village: true }), plot: undefined };
  const rows = [...villageRows(), plotRow(6, "home", { x: 21, y: 64, z: 8 }, "Dirk", { village: true }), plotRow(7, "farm", { x: 0, y: 64, z: 60 }, "Tom", { village: true }), box];
  assert.deepEqual(villageMembers(rows, "self"), ["Dirk", "Nyx"]);
});

/**
 * The host's home and a member's house on its land, as the store of `self` holds them (another's row is a village row, its own
 * never), the member's farm touching only the host's home (its own land id, so only the contact joins it), the host's farm,
 * and a third member's farm.
 */
function moverRows(self: "mover" | "host" = "mover"): ProtectedArea[] {
  return villageRowsSeenBy(self, [
    plotRow(1, "home", HOST_DOOR, "host"),
    plotRow(2, "home", MOVER_DOOR, "mover"),
    plotRow(3, "farm", { x: -17, y: 64, z: 0 }, "mover", { landId: 3 }),
    plotRow(4, "farm", { x: 0, y: 64, z: 17 }, "host"),
    plotRow(5, "farm", { x: 0, y: 64, z: -17 }, "third"),
  ]);
}
const MOVER_DOOR: Position = { x: 21, y: 64, z: 8 };

test("litPlots: a mover lights its own plots of the village land, the farm joined to the host's home by contact included", () => {
  assert.deepEqual(litPlots(moverRows(), "mover", DIM, MOVER_DOOR).map((plot) => plot.regionId), [2, 3]);
});

test("litPlots: a member whose own home plot does not cover the door lights nothing there, its farm included", () => {
  assert.deepEqual(litPlots(moverRows(), "mover", DIM, HOST_DOOR), []);
});

test("litPlots: the host lights its own plots of the land, never a member's house or farm, nor a third member's farm", () => {
  assert.deepEqual(litPlots(moverRows("host"), "host", DIM, HOST_DOOR).map((plot) => plot.regionId), [1, 4]);
});

test("litPlots: with no village row on the land it is the bot's home land as before", () => {
  const areas = villageRows().filter((area) => area.village !== true);
  assert.deepEqual(litPlots(areas, "self", DIM, HOST_DOOR), homeLand(ownPlots(areas, "self", DIM), HOST_DOOR));
});

test("litPlots: a moved home whose door holds no plot reads no land, the old one's included", () => {
  const far: Position = { x: 500, y: 64, z: 500 };
  assert.deepEqual(litPlots(moverRows(), "mover", DIM, far), []);
  assert.deepEqual(litPlots(villageRows(), "self", DIM, far), []);
});

test("onVillageLand: true when a village row is on the door's land, false when none is", () => {
  assert.equal(onVillageLand(moverRows(), "mover", DIM, MOVER_DOOR), true);
  assert.equal(onVillageLand(villageRows().filter((area) => area.village !== true), "self", DIM, HOST_DOOR), false);
});

test("onVillageLand: a member's house kept as its claim box (no plot) counts when it touches the land, not when it stands apart", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const on = (west: number) => onVillageLand([home, houseBoxRow(2, "alice", west, -5, west + 2, 5)], "self", DIM, HOST_DOOR);
  assert.deepEqual([on(11), on(17)], [true, false]);
});

test("workedPlots: moved, it is the village land of the home door only", () => {
  const areas = [...villageRows(), plotRow(5, "farm", { x: 0, y: 64, z: 100 }, "self")];
  const plots = workedPlots(areas, "self", DIM, { door: HOST_DOOR, moved: true });
  assert.deepEqual(plots.map((plot) => plot.regionId), [1, 2, 3]);
});

/** A plain village row: a house as its claim's box (no plot), owned by `owner`, from x0..x1 and z0..z1 at height 64 to 67. */
function houseBoxRow(regionId: number, owner: string, x0: number, z0: number, x1: number, z1: number): ProtectedArea {
  return { regionId, label: `house of ${owner}`, owner, min: { x: x0, y: 64, z: z0 }, max: { x: x1, y: 67, z: z1 }, landId: regionId, dimension: DIM, village: true };
}

test("landBoxes: a plot of the village land is a box with house false, a plain village box touching the land is a box with house true", () => {
  const areas = [plotRow(1, "home", HOST_DOOR, "self"), houseBoxRow(2, "alice", 11, -5, 13, 5)];
  const boxes = landBoxes(areas, "self", DIM, HOST_DOOR);
  assert.equal(boxes.length, 2);
  assert.deepEqual(boxes.map((box) => box.house), [false, true]);
  assert.deepEqual(boxes[1], { min: { x: 11, y: 64, z: -5 }, max: { x: 13, y: 67, z: 5 }, house: true });
});

test("landBoxes: a house stored as a claim box beside the land is inside the wall line, the same in both orders of the rows", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const house = houseBoxRow(2, "alice", 11, -5, 13, 5);
  const first = landBoxes([home, house], "self", DIM, HOST_DOOR);
  const second = landBoxes([house, home], "self", DIM, HOST_DOOR);
  assert.deepEqual(second, first);
  const line = wallLine(first).map((column) => `${column.x},${column.z}`);
  assert.ok(!line.includes("12,0"), "the house's inner column is on the line");
  assert.ok(line.includes("13,0"), "the house's east edge is not on the line: it borders the outside at 14,0");
});

test("landBoxes: two village rows with the same box give one box", () => {
  const house = houseBoxRow(2, "alice", 11, -5, 13, 5);
  const boxes = landBoxes([plotRow(1, "home", HOST_DOOR, "self"), house, { ...house, regionId: 3 }], "self", DIM, HOST_DOOR);
  assert.deepEqual(boxes.map((box) => box.house), [false, true]);
});

test("landBoxes: a village row against the home plot in another dimension is no box", () => {
  const house = { ...houseBoxRow(2, "alice", 11, -5, 13, 5), dimension: "minecraft:the_nether" };
  const boxes = landBoxes([plotRow(1, "home", HOST_DOOR, "self"), house], "self", DIM, HOST_DOOR);
  assert.deepEqual(boxes.map((box) => box.house), [false]);
});

test("landBoxes: a plain village row against the home plot (x -10..10, z -10..10) is a box at 4 shared blocks or an overlap, and none at 3, at a corner only, or far away", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const cases: ReadonlyArray<readonly [string, number, number, number, number, boolean]> = [
    ["4 shared blocks of side", 11, 7, 13, 11, true],
    ["3 shared blocks of side", 11, 8, 13, 12, false],
    ["an overlap", 8, -2, 12, 2, true],
    ["a corner only", 11, 11, 13, 13, false],
    ["far away", 40, 0, 42, 4, false],
  ];
  for (const [label, x0, z0, x1, z1, inside] of cases) {
    const boxes = landBoxes([home, houseBoxRow(2, "alice", x0, z0, x1, z1)], "self", DIM, HOST_DOOR);
    assert.equal(boxes.length, inside ? 2 : 1, `${label}: ${boxes.length} boxes`);
  }
});
