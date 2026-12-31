import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import type { KnownFarm } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { protectRegionOutcomes } from "../../../src/actions/protect-region/contract.ts";
import { PLOT_CONTACT, plotBox, sharedSide, type PlotKind } from "../../../src/world/plots.ts";
import { buildLevel } from "./build-level.ts";
import type { LandPlot } from "./farm-land.ts";
import { findPlot, noRoomWhy, plotName, plotPlaces, plotsNamed, ROOM_PLACES, roomLine, sideOf, unreadWork, type PlotWish } from "./places.ts";
import { protectBuilt, protectPlot, releasePlot } from "./reserve.ts";
import { homePlotClash, knownBases, landNear, ownPlots, PLOT_SIDES, ruleRow, type Plot, type PlaceWork, type PlotPlace, type PlotSide } from "./plots.ts";
import { noteArea } from "../skills/protected-areas.ts";
import { protectedAreaOfRow } from "../runtime-regions.ts";
import { LandSurvey } from "./survey.ts";
import { TillFacts } from "../farming/site.ts";

const DIM = "minecraft:overworld";
const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const DOOR: Position = { x: 0, y: 64, z: 0 };

type Found = Awaited<ReturnType<typeof findPlot>>;

/** The found centre and land; fails the test with the refusal when there is none. */
function found(result: Found): { readonly centre: Position; readonly land: readonly Plot[] } {
  if ("refused" in result) assert.fail(result.refused);
  return result;
}

/** A plot row of `kind` at `centre`, its box from the store's rule (`plotBox`). */
function plotRow(regionId: number, kind: PlotKind, centre: Position, owner: string, landId: number | null = null): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId, dimension: DIM };
}

/** A plain box (no plot) of `owner`. */
function boxRow(regionId: number, owner: string, min: Position, max: Position, landId: number | null = null): ProtectedArea {
  return { regionId, label: "box", owner, min, max, landId, dimension: DIM };
}

/** Every place for a farm beside the land `owner` keeps in `areas`, the bot standing at `standing`. */
function placesOf(areas: readonly ProtectedArea[], owner = "Ayla", standing: Position = ORIGIN): readonly PlotPlace[] {
  return plotPlaces("farm", ownPlots(areas, owner, DIM), areas, standing, owner);
}

// A village home is judged on its contact box: what stands beside a small one is its land, not a stranger's base.
test("a seen row beside a village's small home, off its 9 x 9 plot but on its 21 x 21 box, is no base to keep off; a plain bot's small home reads as before", () => {
  const home = (village: boolean): ProtectedArea => ({ ...plotRow(1, "home", ORIGIN, "Ayla"), ...plotBox("home", ORIGIN, true), ...(village && { village: true }) });
  const seenFrom = (x: number): ProtectedArea => ({ ...boxRow(2, "Tom", { x, y: 63, z: -4 }, { x: x + 8, y: 70, z: 4 }), seen: true });
  // The 21 x 21 box round the door ends at x 10: a row from 11 shares a side of it, one from 12 does not.
  for (const [village, x, base] of [[true, 11, false], [true, 12, true], [false, 11, true]] as const) {
    assert.deepEqual(knownBases([home(village), seenFrom(x)], "Ayla"), base ? [seenFrom(x)] : [], `village ${village}, row from x ${x}`);
  }
});

/** The place beside the plot of region `regionId` on `side`, if it has room. */
function placeOf(places: readonly PlotPlace[], regionId: number, side: PlotSide): PlotPlace | undefined {
  return places.find((place) => place.beside.regionId === regionId && place.side === side);
}

/** The farm spots on the east face of a home at the origin (x 17, whatever their place), when `areas` holds it and `owner` is the bot. */
function eastFarmSpots(areas: readonly ProtectedArea[], owner = "Ayla"): readonly Position[] {
  return placesOf(areas, owner).flatMap((place) => place.spots).filter((spot) => spot.x === 17);
}

/** Whether a farm centred on `spot` shares a side of at least 4 blocks with `plot`. */
function sharedWith(plot: Plot, spot: Position): boolean {
  const box = plotBox("farm", spot);
  return sharedSide(box, plot) >= PLOT_CONTACT;
}

function homeAt(door: Position): HomeRecord {
  const house: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door, facing: "north", materials: { wall: "dirt" } };
  return {
    name: "home",
    door,
    facing: house.facing,
    dimension: "overworld",
    min: { x: door.x - 5, y: door.y, z: door.z - 5 },
    max: { x: door.x + 5, y: door.y, z: door.z + 5 },
    house,
  };
}

/** A skill context of the fake, whose bot is `self` ("self" is the owner the fake gives its own rows). */
function contextFor(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", ...extra };
}

/** The first spot offered: the choice of a test that does not judge the ground. */
async function firstSpot(spots: readonly Position[]): Promise<{ readonly centre: Position } | { readonly refused: string }> {
  return { centre: spots[0]! };
}

test("places touch the land: a farm beside a home has 27 spots on its east face, named by the sector they lie in, all of your home", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla")];
  const places = placesOf(areas);
  const onFace = (side: PlotSide) => (placeOf(places, 1, side)?.spots ?? []).filter((spot) => spot.x === 17);
  const zRange = (list: readonly Position[]) => [Math.min(...list.map((spot) => spot.z)), Math.max(...list.map((spot) => spot.z))];
  assert.equal(onFace("east").length, 15);
  assert.deepEqual(zRange(onFace("east")), [-7, 7]);
  assert.equal(onFace("south-east").length, 6);
  assert.deepEqual(zRange(onFace("south-east")), [8, 13]);
  assert.equal(onFace("north-east").length, 6);
  assert.deepEqual(zRange(onFace("north-east")), [-13, -8]);
  const all = places.flatMap((place) => place.spots);
  assert.equal(all.filter((spot) => spot.x === 17).length, 27);
  assert.ok(places.every((place) => place.beside.regionId === 1 && place.beside.kind === "home"));
  assert.ok(all.every((spot) => spot.y === 64));
  assert.ok(!all.some((spot) => spot.x === 18), "a farm at x 18 shares no block with the home");
  assert.ok(!all.some((spot) => spot.x === 17 && spot.z === 17), "a corner alone is no contact");
});

test("a home alone has a place on each of the 8 sides, clockwise from north, as many spots as its faces and corners give", () => {
  const places = placesOf([plotRow(1, "home", ORIGIN, "Ayla")]);
  assert.deepEqual(
    places.map((place) => [place.side, place.spots.length]),
    [["north", 15], ["north-east", 12], ["east", 15], ["south-east", 12], ["south", 15], ["south-west", 12], ["west", 15], ["north-west", 12]],
  );
});

test("a spot beside a pen on the east of the home is north of the pen, never north of the home", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(2, "pen", { x: 18, y: 64, z: 0 }, "Ayla", 1)];
  const places = placesOf(areas);
  const touchingPenNorth: Position = { x: 18, y: 64, z: -14 };
  assert.ok(placeOf(places, 2, "north")?.spots.some((spot) => sameSpot(spot, touchingPenNorth)), "the farm at 18 64 -14 touches the pen's north face: north of the pen");
  assert.ok(!places.filter((place) => place.beside.regionId === 1).some((place) => place.spots.some((spot) => sameSpot(spot, touchingPenNorth))), "it touches no home");
});

test("a spot touching two plots is in both places and named once in the room line, by its first place", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(2, "pen", { x: 18, y: 64, z: -3 }, "Ayla", 1)];
  const land = ownPlots(areas, "Ayla", DIM);
  const places = placesOf(areas);
  const both: Position = { x: 10, y: 64, z: -17 };
  const holders = places.filter((place) => place.spots.some((spot) => sameSpot(spot, both))).map((place) => [place.beside.kind, place.side]);
  assert.deepEqual(holders, [["home", "north-east"], ["pen", "north-west"]], "a farm at 10 -17 touches the home's north face (north-east of its centre) and the pen's north face (north-west of its centre)");
  const [home, pen] = land as [Plot, Plot];
  const line = roomLine("farm", land, [
    { beside: home, side: "north-east", spot: both, work: 0 },
    { beside: pen, side: "north-west", spot: both, work: 0 },
  ]);
  assert.equal(line, "room for a farm: north-east of your home (flat)");
  // Unread, the pen's north-west place holds only spots the home's north-east place already has: it is not listed again.
  const unread = unreadWork(places).map((work) => `${work.beside.kind} ${work.side}`);
  assert.equal(unread.length, places.length - 1);
  assert.ok(unread.includes("pen north") && !unread.includes("pen north-west"), unread.join(", "));
});

test("two pens are pen 1 and pen 2 by region id, one pen is pen, a farm and a home are named by their kind", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(3, "pen", { x: 18, y: 64, z: 0 }, "Ayla", 1), plotRow(2, "pen", { x: -18, y: 64, z: 0 }, "Ayla", 1), plotRow(4, "farm", { x: 0, y: 64, z: 17 }, "Ayla", 1)];
  const land = ownPlots(areas, "Ayla", DIM);
  assert.deepEqual(land.map((plot) => plotName(plot, land)), ["home", "pen 1", "pen 2", "farm"]);
  assert.deepEqual(land.map((plot) => plot.regionId), [1, 2, 3, 4]);
  const reversed = [...land].reverse();
  assert.deepEqual(land.map((plot) => plotName(plot, reversed)), ["home", "pen 1", "pen 2", "farm"], "the number follows the region id, not the order of the list");
  const one = ownPlots(areas.slice(0, 2), "Ayla", DIM);
  assert.deepEqual(one.map((plot) => plotName(plot, one)), ["home", "pen"]);
});

test("sideOf reads the eight 45-degree sectors from the plot's centre, north is -z", () => {
  const home = ownPlots([plotRow(1, "home", ORIGIN, "Ayla")], "Ayla", DIM)[0]!;
  const side = (z: number): PlotSide => sideOf(home, { x: 17, y: 64, z });
  assert.equal(side(-7), "east");
  assert.equal(side(7), "east");
  assert.equal(side(8), "south-east");
  assert.equal(side(13), "south-east");
  assert.equal(side(-8), "north-east");
  assert.equal(side(-13), "north-east");
  assert.equal(sideOf(home, ORIGIN), "north", "the plot's own centre is north");
});

test("sideOf names every sector of the plot, one point each side of each bound, seen from that plot", () => {
  const home = ownPlots([plotRow(1, "home", ORIGIN, "Ayla")], "Ayla", DIM)[0]!;
  const table: readonly [number, number, PlotSide][] = [
    [-17, 0, "west"], [0, 17, "south"], [0, -17, "north"], [-17, 17, "south-west"], [-17, -17, "north-west"], [17, 17, "south-east"],
    [-17, 7, "west"], [-17, 8, "south-west"], [-17, -8, "north-west"], [-17, -7, "west"],
    [-7, 17, "south"], [-8, 17, "south-west"], [7, 17, "south"], [8, 17, "south-east"],
    [-7, -17, "north"], [-8, -17, "north-west"], [7, -17, "north"], [8, -17, "north-east"],
  ];
  for (const [x, z, side] of table) assert.equal(sideOf(home, { x, y: 64, z }), side, `${x} ${z} is ${side}`);
  const pen = ownPlots([plotRow(2, "pen", { x: 40, y: 64, z: 40 }, "Ayla")], "Ayla", DIM)[0]!;
  assert.equal(sideOf(pen, { x: 40, y: 64, z: 20 }), "north", "the direction is read from the plot it is asked of, not from another plot");
});

test("nearest first: with no work known, the east spot nearest the bot comes first in its place", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla")];
  const places = placesOf(areas, "Ayla", { x: 30, y: 64, z: 5 });
  assert.deepEqual(placeOf(places, 1, "east")?.spots[0], { x: 17, y: 64, z: 5 });
});

test("a spot under another owner's box is not offered; the spots beyond it still are", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), boxRow(2, "Tom", { x: 12, y: 60, z: -2 }, { x: 14, y: 70, z: 2 })];
  const east = eastFarmSpots(areas);
  assert.ok(!east.some((spot) => spot.z === 0), "a farm at z 0 would cover Tom's box");
  assert.ok(east.some((spot) => spot.z === -13), "a farm at z -13 covers none of it");
});

test("an own old box holding the whole candidate plot does not block it; a smaller own box does", () => {
  const whole = [plotRow(1, "home", ORIGIN, "Ayla"), boxRow(2, "Ayla", { x: 11, y: 60, z: -6 }, { x: 23, y: 74, z: 6 })];
  assert.ok(eastFarmSpots(whole).some((spot) => spot.x === 17 && spot.z === 0));
  const smaller = [plotRow(1, "home", ORIGIN, "Ayla"), boxRow(2, "Ayla", { x: 12, y: 62, z: -2 }, { x: 14, y: 66, z: 2 })];
  assert.ok(!eastFarmSpots(smaller).some((spot) => spot.x === 17 && spot.z === 0));
});

test("an own leveling margin a killed job left hides no place; another owner's row of that name blocks", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const margin = (owner: string): ProtectedArea => ({ ...boxRow(2, owner, { x: -9, y: 56, z: -5 }, { x: 9, y: 70, z: 13 }), label: "leveling 9x9" });
  assert.deepEqual(placesOf([home, margin("Ayla")]), placesOf([home]));
  assert.notDeepEqual(placesOf([home, margin("Tom")]), placesOf([home]));
});

function sameSpot(left: Position, right: Position): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z;
}

const SPOT: Position = { x: 0, y: 64, z: 0 };

test("the room line lists places least work first, unread last, equal work in the list's order; no place is null", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(2, "pen", { x: 18, y: 64, z: 0 }, "Ayla", 1)];
  const land = ownPlots(areas, "Ayla", DIM);
  const [home, pen] = land as [Plot, Plot];
  const at = (x: number): Position => ({ ...SPOT, x });
  const mixed: PlaceWork[] = [
    { beside: home, side: "south", spot: at(1), work: 0 },
    { beside: pen, side: "north", spot: at(2), work: 35 },
    { beside: home, side: "north", spot: at(3), work: 410 },
    { beside: home, side: "east", unread: true },
  ];
  assert.equal(roomLine("farm", land, mixed), "room for a farm: south of your home (flat), north of your pen (35 blocks to level), north of your home (410 blocks to level), east of your home (unread)");
  const tied: PlaceWork[] = [
    { beside: pen, side: "north", spot: at(4), work: 0 },
    { beside: home, side: "south", spot: at(5), work: 0 },
    { beside: home, side: "east", unread: true },
    { beside: pen, side: "west", unread: true },
  ];
  assert.equal(roomLine("farm", land, tied), "room for a farm: north of your pen (flat), south of your home (flat), east of your home (unread), west of your pen (unread)");
  assert.equal(roomLine("pen", land, []), null);
});

test("the room line names at most 6 places", () => {
  const home = ownPlots([plotRow(1, "home", ORIGIN, "Ayla")], "Ayla", DIM)[0]!;
  const sides: PlotSide[] = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
  const work = sides.map((side, index): PlaceWork => ({ beside: home, side, spot: { ...SPOT, x: index }, work: 0 }));
  const line = roomLine("farm", [home], work);
  assert.equal(line, "room for a farm: north of your home (flat), north-east of your home (flat), east of your home (flat), south-east of your home (flat), south of your home (flat), south-west of your home (flat)");
  assert.equal(ROOM_PLACES, 6);
});

test("a named place without room is refused with the room line, and no other place is taken", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: 11, y: 50, z: -30 }, max: { x: 40, y: 90, z: 30 } });
  let chosenFrom: readonly Position[] | undefined;
  const result = await findPlot(contextFor(runtime), "farm", { beside: "home", side: "east" }, async (spots) => {
    chosenFrom = spots;
    return { centre: spots[0]! };
  });
  assert.ok("refused" in result);
  assert.ok(result.refused.startsWith("no room for a farm east of your home; room for a farm: "), result.refused);
  assert.ok(!result.refused.includes("east of your home ("), "the refused place is not offered in the line");
  assert.equal(chosenFrom, undefined, "choose is never asked");
});

// The model sends back the words it was shown (first warehouse bench, 25 Dec: "north of your home" answered by "your home").
test("a beside in the words of the room line names that very plot and no other", () => {
  const at = (regionId: number, kind: PlotKind, x: number, member?: string): LandPlot =>
    ({ regionId, kind, centre: { x, y: 64, z: 0 }, ...plotBox(kind, { x, y: 64, z: 0 }), landId: 1, ...(member !== undefined && { member }) });
  const land = [at(1, "home", 0), at(2, "farm", 20), at(3, "farm", 40), at(4, "pen", 60), at(5, "warehouse", 80), at(6, "home", 100, "Theo"), at(7, "farm", 120, "Theo"), at(8, "farm", 140, "Theo")];
  const words = land.map((plot) => {
    const line = roomLine("farm", land, [{ beside: plot, side: "north", unread: true }]) ?? "";
    return line.slice(line.indexOf("north of ") + "north of ".length, -" (unread)".length);
  });
  assert.deepEqual(words, ["your home", "your farm 1", "your farm 2", "your pen", "your warehouse", `"Theo"'s home`, `"Theo"'s farm 1`, `"Theo"'s farm 2`]);
  for (const [index, beside] of words.entries()) assert.deepEqual(plotsNamed(land, beside), [land[index]], beside);
  assert.deepEqual(plotsNamed(land, " Your Home "), [land[0]], "case and spaces at the ends do not count");
  assert.deepEqual(plotsNamed(land, "your farm"), [land[1], land[2]], "a bare kind is any of the bot's own");
  assert.deepEqual(plotsNamed(land.slice(5), "your home"), [], "\"your\" never names a member's plot");
});

test("a refusal of a place named with \"your\" says \"your\" once", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  assert.deepEqual(await findPlot(contextFor(runtime), "farm", { beside: "your home" }, firstSpot), { refused: "no room for a farm beside your home" });
  assert.deepEqual(await findPlot(contextFor(runtime), "farm", { beside: "your home", side: "east" }, firstSpot), { refused: "no room for a farm east of your home" });
});

test("side alone: that side of every plot; beside alone: any side of that plot; a bare kind means any plot of it", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }] });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: -30 } };
  const offered = async (wish: PlotWish) => {
    let spots: readonly Position[] = [];
    found(await findPlot(contextFor(runtime), "farm", wish, async (list) => {
      spots = list;
      return { centre: list[0]! };
    }));
    return spots;
  };
  const land = ownPlots(runtime.areas as ProtectedArea[], "self", DIM);
  const [home, pen] = land as [Plot, Plot];
  const north = await offered({ side: "north" });
  assert.ok(north.some((spot) => sideOf(home, spot) === "north" && spot.x <= 10), "north of the home");
  assert.ok(north.some((spot) => sameSpot(spot, { x: 18, y: 64, z: -14 })), "north of the pen");
  assert.ok(north.every((spot) => sideOf(home, spot) === "north" || sideOf(pen, spot) === "north"), "no other side");
  const firstPlotsCount = north.filter((spot) => sideOf(home, spot) === "north").length;
  assert.ok(north.slice(0, firstPlotsCount).every((spot) => sideOf(home, spot) === "north"), "the land's first plot's north side comes first, then the others'");
  const besidePen = await offered({ beside: " PEN " });
  assert.ok(besidePen.length > 0 && besidePen.every((spot) => sharedWith(pen, spot)), "every spot touches the pen, any side");
  assert.ok(besidePen.some((spot) => sideOf(pen, spot) === "north") && besidePen.some((spot) => sideOf(pen, spot) === "east"));
  const several = new FakeRuntime();
  several.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }, { x: -18, y: 64, z: 0 }] });
  const pens = ownPlots(several.areas as ProtectedArea[], "self", DIM);
  const [, firstPen, secondPen] = pens as [Plot, Plot, Plot];
  const spotsFor = async (name: string) => {
    let spots: readonly Position[] = [];
    found(await findPlot(contextFor(several), "farm", { beside: name }, async (list) => {
      spots = list;
      return { centre: list[0]! };
    }));
    return spots;
  };
  const bare = await spotsFor("pen");
  assert.ok(bare.some((spot) => sharedWith(firstPen, spot)) && bare.some((spot) => sharedWith(secondPen, spot)), "pen means either pen");
  const second = await spotsFor("pen 2");
  assert.ok(second.length > 0 && second.every((spot) => sharedWith(secondPen, spot)), "pen 2 is the second pen only");
});

test("an unknown name is refused with the plots the land has and the room line; a number is not a bare kind", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }, { x: -18, y: 64, z: 0 }] });
  const barn = await findPlot(contextFor(runtime), "farm", { beside: "barn" }, firstSpot);
  assert.ok("refused" in barn);
  assert.ok(barn.refused.startsWith('you have no "barn" on this land, only home, pen 1, pen 2; room for a farm: '), barn.refused);
  // A word that names no plot and no place is refused with the words sent, as before the room line's words were read.
  for (const beside of ["north of your barn", "up of your home", "farm 1", "my_land"]) {
    const answer = await findPlot(contextFor(runtime), "farm", { beside }, firstSpot);
    assert.ok("refused" in answer && answer.refused.startsWith(`you have no "${beside}" on this land, only home, pen 1, pen 2; `), JSON.stringify(answer));
  }
  const third = await findPlot(contextFor(runtime), "farm", { beside: "pen 3" }, firstSpot);
  assert.ok("refused" in third && third.refused.startsWith('you have no "pen 3" on this land, only home, pen 1, pen 2; '), JSON.stringify(third));
});

test("a refused beside keeps its quotes escaped and its line whole, and a name with a line break still names its plot", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }] });
  const quoted = await findPlot(contextFor(runtime), "farm", { beside: '#1 "a"\nb' }, firstSpot);
  assert.ok("refused" in quoted && quoted.refused.startsWith('you have no "#1 \\"a\\" b" on this land, only home, pen; '), JSON.stringify(quoted));
  const nowhere = new FakeRuntime();
  nowhere.seedLand({ home: ORIGIN });
  nowhere.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  assert.deepEqual(await findPlot(contextFor(nowhere), "farm", { beside: "home\n" }, firstSpot), { refused: "no room for a farm beside your home" });
  assert.deepEqual(await findPlot(contextFor(nowhere), "farm", { beside: "home\n", side: "north" }, firstSpot), { refused: "no room for a farm north of your home" });
});

test("a refused beside is cut at 96 characters, so the closing quote follows the 96th", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }] });
  const long = await findPlot(contextFor(runtime), "farm", { beside: "a".repeat(97) }, firstSpot);
  assert.ok("refused" in long && long.refused.startsWith(`you have no "${"a".repeat(96)}" on this land, `), JSON.stringify(long));
});

test("side alone or beside alone with no room: the refusal names what was asked", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: 5 }, max: { x: 40, y: 90, z: 40 } });
  const south = await findPlot(contextFor(runtime), "farm", { side: "south" }, firstSpot);
  assert.ok("refused" in south && south.refused.startsWith("no room for a farm on the south side of your land; room for a farm: north of your home"), JSON.stringify(south));
  const nowhere = new FakeRuntime();
  nowhere.seedLand({ home: ORIGIN });
  nowhere.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  assert.deepEqual(await findPlot(contextFor(nowhere), "farm", { side: "east" }, firstSpot), { refused: "no room for a farm on the east side of your land" });
  assert.deepEqual(await findPlot(contextFor(nowhere), "farm", { beside: "home" }, firstSpot), { refused: "no room for a farm beside your home" });
});

test("a seventh place left out of the room line is still accepted when named", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const refusal = await findPlot(contextFor(runtime), "farm", {}, async () => ({ refused: "the ground is water" }));
  assert.ok("refused" in refusal);
  assert.ok(!/(^|, )west of your home/u.test(refusal.refused) && !refusal.refused.includes("north-west of your home"), "west and north-west are the 7th and 8th: left out of the line");
  let offered: readonly Position[] = [];
  const result = found(await findPlot(contextFor(runtime), "farm", { beside: "home", side: "north-west" }, async (spots) => {
    offered = spots;
    return { centre: spots[0]! };
  }));
  const home = ownPlots(runtime.areas as ProtectedArea[], "self", DIM)[0]!;
  assert.equal(sideOf(home, result.centre), "north-west");
  assert.equal(offered.length, 12);
});

test("a \"beside\" in the room line's words is a place: \"south-west of your home\" is that side of the home, and the words win over a side given with them", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const home = ownPlots(runtime.areas as ProtectedArea[], "self", DIM)[0]!;
  const offeredFor = async (wish: PlotWish) => {
    let spots: readonly Position[] = [];
    found(await findPlot(contextFor(runtime), "farm", wish, async (list) => {
      spots = list;
      return { centre: list[0]! };
    }));
    return spots;
  };
  const southWest = await offeredFor({ beside: "south-west of your home" });
  assert.ok(southWest.length > 0 && southWest.every((spot) => sideOf(home, spot) === "south-west"), "every spot is south-west of the home");
  const beside = await offeredFor({ beside: "north of your home", side: "west" });
  assert.ok(beside.length > 0 && beside.every((spot) => sideOf(home, spot) === "north"), "the place's side wins over the side given");
  // A bare side word in "beside" is the same wish as that side.
  assert.deepEqual(await offeredFor({ beside: "west" }), await offeredFor({ side: "west" }));
  // The words win over the side given with them, a diagonal side too.
  assert.deepEqual(await offeredFor({ beside: "north-west", side: "north" }), await offeredFor({ side: "north-west" }));
});

test("\"north of your pen 2\" is the north of the second pen, and \"north of your farm\" is the north of the farm plot", async () => {
  const pens = new FakeRuntime();
  pens.seedLand({ home: ORIGIN, pens: [{ x: 18, y: 64, z: 0 }, { x: -18, y: 64, z: 0 }] });
  const [, , secondPen] = ownPlots(pens.areas as ProtectedArea[], "self", DIM) as [Plot, Plot, Plot];
  let offered: readonly Position[] = [];
  found(await findPlot(contextFor(pens), "pen", { beside: "north of your pen 2" }, async (list) => {
    offered = list;
    return { centre: list[0]! };
  }));
  assert.ok(offered.length > 0 && offered.every((spot) => sideOf(secondPen, spot) === "north"), "north of pen 2, and only pen 2's north");
  const farms = new FakeRuntime();
  farms.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] });
  const farm = ownPlots(farms.areas as ProtectedArea[], "self", DIM).find((plot) => plot.kind === "farm")!;
  let beside: readonly Position[] = [];
  found(await findPlot(contextFor(farms), "farm", { beside: "north of your farm" }, async (list) => {
    beside = list;
    return { centre: list[0]! };
  }));
  assert.ok(beside.length > 0 && beside.every((spot) => sideOf(farm, spot) === "north"), "north of the farm plot, not the farm's name as a place of the home");
});

test("a place of the room line with no room is refused with its words, as a side and a plot's name are", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: 11, y: 50, z: -30 }, max: { x: 40, y: 90, z: 30 } });
  const result = await findPlot(contextFor(runtime), "farm", { beside: "east of your home" }, firstSpot);
  assert.ok("refused" in result);
  assert.ok(result.refused.startsWith("no room for a farm east of your home; room for a farm: "), result.refused);
});

test("no room touching the land when every spot is taken", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  assert.deepEqual(await findPlot(contextFor(runtime), "farm", {}, firstSpot), { refused: "no room for a farm touching your land: no farm can be made beside your land for now" });
});

test("a farm or a pen with no land is refused until a house is built", async () => {
  assert.deepEqual(await findPlot(contextFor(new FakeRuntime()), "farm", {}, firstSpot), {
    refused: "build a house first: a farm or a pen goes beside your land",
  });
});

test("an old home with no plot gets its plot first, on its door", async () => {
  const runtime = new FakeRuntime();
  const result = found(await findPlot(contextFor(runtime, { home: () => homeAt(DOOR) }), "farm", { side: "east" }, firstSpot));
  assert.equal(runtime.plotRequests[0]?.kind, "home");
  assert.deepEqual(runtime.plotRequests[0]?.centre, DOOR);
  assert.equal(runtime.plotRequests[0]?.label, "home");
  assert.deepEqual(result.land.map((plot) => plot.kind), ["home"]);
});

test("an old home of another dimension reserves no plot in this one: the bot has no land here", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  const result = await findPlot(contextFor(runtime, { home: () => homeAt(DOOR) }), "farm", {}, firstSpot);
  assert.deepEqual(runtime.plotRequests, []);
  assert.deepEqual(result, { refused: "build a house first: a farm or a pen goes beside your land" });
});

test("a pen's land is the home's only when the home is in this dimension: in another one it is the land nearest the bot", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether", position: { x: 200, y: 64, z: 3 } };
  runtime.seedLand({ home: ORIGIN });
  runtime.seedLand({ home: { x: 200, y: 64, z: 0 } });
  const pen = found(await findPlot(contextFor(runtime, { home: () => homeAt(DOOR) }), "pen", {}, firstSpot));
  assert.deepEqual(pen.land.map((plot) => plot.regionId), [2], "the overworld home's door at 0 0 does not pick the land");
});

test("only the bot's own plots of its dimension are its land: another owner's plot and an own plot of another dimension are not", () => {
  const nether = { ...plotRow(3, "home", { x: 100, y: 64, z: 0 }, "Ayla"), dimension: "minecraft:the_nether" };
  const areas = [plotRow(1, "home", ORIGIN, "AYLA"), plotRow(2, "farm", { x: 17, y: 64, z: 0 }, "Tom", 1), nether];
  assert.deepEqual(ownPlots(areas, "ayla", DIM).map((plot) => plot.regionId), [1]);
});

test("a farm spot beside another owner's plot is not offered, and a row of another dimension blocks nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.seedLand({ home: { x: 27, y: 64, z: 0 }, owner: "Tom" });
  runtime.seedLand({ home: { x: 0, y: 64, z: -27 }, dimension: "minecraft:the_nether" });
  const offered: Position[][] = [];
  found(await findPlot(contextFor(runtime), "farm", {}, async (spots) => {
    offered.push([...spots]);
    return { centre: spots[0]! };
  }));
  const spots = offered[0]!;
  assert.ok(!spots.some((spot) => spot.x === 17 && spot.z === 0), "Tom's home at 27 0 covers the farm at 17 0");
  assert.ok(spots.some((spot) => spot.x === 0 && spot.z === -17), "the nether home at 0 -27 blocks nothing here");
});

test("an old home whose plot is refused says the way out: release the box that holds it", async () => {
  const runtime = new FakeRuntime();
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -2, y: 60, z: -2 }, max: { x: 2, y: 70, z: 2 } });
  const result = await findPlot(contextFor(runtime, { home: () => homeAt(DOOR) }), "farm", {}, firstSpot);
  assert.ok("refused" in result);
  assert.ok(result.refused.startsWith("your home has no plot: [PLOT_OVERLAP] "), result.refused);
  assert.ok(result.refused.endsWith("; release_area #9 if it is no longer theirs"), result.refused);
});

test("an old home beside the bot's own plot says to build at least 21 blocks from that plot, never to release it", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, owner: "Ayla" });
  const result = await findPlot(contextFor(runtime, { self: "Ayla", home: () => homeAt({ x: 15, y: 64, z: 0 }) }), "pen", {}, firstSpot);
  assert.ok("refused" in result);
  assert.ok(result.refused.startsWith("your home has no plot: [PLOT_OVERLAP] "), result.refused);
  assert.ok(result.refused.endsWith("; improve or build your home at least 21 blocks from #1"), result.refused);
  assert.doesNotMatch(result.refused, /release_area/u);
});

test("a pen's land is the home's; a farm's is the land nearest the bot", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.seedLand({ home: { x: 200, y: 64, z: 0 } });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 200, y: 64, z: 3 } };
  const context = contextFor(runtime, { home: () => homeAt(DOOR) });
  assert.deepEqual(found(await findPlot(context, "pen", {}, firstSpot)).land.map((plot) => plot.regionId), [1]);
  const farm = found(await findPlot(context, "farm", {}, firstSpot));
  assert.deepEqual(farm.land.map((plot) => plot.regionId), [2]);
  assert.ok(farm.centre.x > 100, "a farm of the far land is beside the bot, not the home");
});

test("a farm plot with no farm note is offered first: its own centre, then the spots", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] });
  const offered: Position[][] = [];
  const choose = async (spots: readonly Position[]) => {
    offered.push([...spots]);
    return { centre: spots[0]! };
  };
  const result = found(await findPlot(contextFor(runtime, { farms: [] }), "farm", {}, choose));
  assert.deepEqual(offered[0]?.[0], { x: 17, y: 64, z: 0 });
  assert.deepEqual(result.centre, { x: 17, y: 64, z: 0 });
});

test("a named place is never swapped for a farm plot with no note: only the named place's spots are offered", async () => {
  for (const wish of [{ side: "west" }, { beside: "home", side: "west" }, { beside: "home" }] as const) {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] });
    const offered: Position[][] = [];
    found(await findPlot(contextFor(runtime, { farms: [] }), "farm", wish, async (spots) => {
      offered.push([...spots]);
      return { centre: spots[0]! };
    }));
    assert.ok(!offered[0]!.some((spot) => spot.x === 17 && spot.z === 0), `the unnoted farm east of the home is not offered for ${JSON.stringify(wish)}`);
  }
});

test("protectPlot notes the plot in context.areas; the same plot again answers existing", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const first = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in first) assert.fail(first.refused);
  assert.equal(first.created, true);
  assert.deepEqual(areas.map((area) => area.plot), [{ kind: "home", centre: DOOR }]);
  const again = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in again) assert.fail(again.refused);
  assert.equal(again.created, false);
  assert.equal(again.plot.regionId, first.plot.regionId);
});

test("a refused plot gives its text and notes nothing", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  runtime.refuseNextPlot("PLOT_NOT_TOUCHING");
  const result = await protectPlot(contextFor(runtime, { areas }), "farm", { x: 40, y: 64, z: 40 }, "farm", "Plant wheat.");
  assert.ok("refused" in result);
  assert.equal(areas.length, 0);
});

test("a built box joins its plot; releasePlot gives the plot and its box back from the notes and the store", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const reserved = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  const built = await protectBuilt(context, reserved.plot, { min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 } }, "house", "Build my house.");
  assert.equal(built.status, "succeeded");
  assert.equal(areas.length, 2);
  const released = await releasePlot(context, reserved.plot);
  assert.equal(released.status, "done");
  assert.equal(areas.length, 0);
  assert.equal(runtime.areas.length, 0);
});

test("a built box outside its plot is refused with the text of the store: one block out on any side of the plot", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const reserved = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  const refusal = { status: "failed", error: `[BUILT_BOX_OUTSIDE_PLOT] The box is not inside plot #${reserved.plot.regionId}: keep its x and z inside the plot, or leave land out.` };
  // The home's plot is x and z -10..10: a one-block box one block out on each side, then the same box on the edge.
  const at = (x: number, z: number) => ({ min: { x, y: 64, z }, max: { x, y: 65, z } });
  for (const [side, x, z] of [["west", -11, 0], ["east", 11, 0], ["north", 0, -11], ["south", 0, 11], ["far", 50, 50]] as const) {
    assert.deepEqual(await protectBuilt(context, reserved.plot, at(x, z), `out ${side}`, "Build my house."), refusal, `a box one block ${side} of the plot is refused`);
  }
  assert.equal(areas.length, 1, "no refused box is noted");
  for (const [side, x, z] of [["west", -10, 0], ["east", 10, 0], ["north", 0, -10], ["south", 0, 10]] as const) {
    assert.equal((await protectBuilt(context, reserved.plot, at(x, z), `edge ${side}`, "Build my house.")).status, "succeeded", `a box on the ${side} edge is inside`);
  }
});

test("a built box whose land is no plot of its owner is refused: a missing row, or another owner's plot", async () => {
  const runtime = new FakeRuntime();
  const missing = await runtime.protectRegion({ min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 }, label: "house", reason: "Build my house.", land: 99 });
  assert.deepEqual(missing, {
    status: "failed",
    error: "[BUILT_BOX_OUTSIDE_PLOT] #99 is not a plot of your land: give the region id of a home, farm, pen or warehouse plot, or leave land out.",
  });
  runtime.seedLand({ home: ORIGIN, owner: "Tom" });
  const tomsPlot = await runtime.protectRegion({ min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 }, label: "house", reason: "Build my house.", land: 1 });
  assert.deepEqual(tomsPlot, {
    status: "failed",
    error: "[BUILT_BOX_OUTSIDE_PLOT] #1 is not a plot of your land: give the region id of a home, farm, pen or warehouse plot, or leave land out.",
  });
  assert.equal(runtime.areas.length, 1);
});

const NOT_A_PLOT = (id: number) => `[BUILT_BOX_OUTSIDE_PLOT] #${id} is not a plot of your land: give the region id of a home, farm, pen or warehouse plot, or leave land out.`;
const HOUSE_BOX = { min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 }, label: "house", reason: "Build my house." };

test("the fake answers a plot request with the store's texts: overlap with a plot, overlap with another's box, no contact, land limit", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const ask = (kind: PlotKind, centre: Position) => runtime.protectPlot({ kind, centre, label: kind, reason: "Plant wheat." });
  assert.deepEqual(await ask("farm", { x: 5, y: 64, z: 0 }), {
    status: "failed",
    error: "[PLOT_OVERLAP] The farm plot would overlap protected region #1 'home' (owner self): choose another side or place.",
  });
  assert.deepEqual(await ask("farm", { x: 40, y: 64, z: 0 }), {
    status: "failed",
    error: "[PLOT_NOT_TOUCHING] A farm plot must touch a plot of your land along at least 4 blocks of a side: build a house first, or choose a side of your land.",
  });
  runtime.areas.push({ regionId: 500, label: "tom's hut", owner: "Tom", min: { x: 12, y: 60, z: -2 }, max: { x: 14, y: 70, z: 2 } });
  assert.deepEqual(await ask("farm", { x: 17, y: 64, z: 0 }), {
    status: "failed",
    error: "[PLOT_OVERLAP] The farm plot would overlap protected region #500 'tom's hut' (owner Tom): it belongs to Tom.",
  });
  for (let land = 1; land < 63; land += 1) runtime.seedLand({ home: { x: land * 100, y: 64, z: 0 } });
  assert.equal(runtime.areas.length, 64, "the first home, 62 more homes and the hut are 64 lands");
  assert.deepEqual(await ask("home", { x: -500, y: 64, z: 0 }), { status: "failed", error: "[LAND_LIMIT_REACHED] 64 lands are already protected; first release an area that is no part of your own land (another player's, or a box on its own)." });
});

test("the fake compares owner names without case, as the store does: a built box joins the plot of the same owner in other case", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, owner: "Ayla" });
  const joined = await runtime.protectRegion({ ...HOUSE_BOX, land: 1, owner: "AYLA" });
  assert.equal(joined.status, "succeeded");
  assert.equal(runtime.areas.length, 2);
  const again = await runtime.protectRegion({ ...HOUSE_BOX, land: 1, owner: "ayla" });
  assert.equal(again.status, "succeeded");
  assert.equal(again.status === "succeeded" && again.created, false, "the store answers created false for a box it holds");
  assert.equal(runtime.areas.length, 2, "the same box again for the same owner in other case is the row already stored");
});

test("the fake refuses a built box whose land is a plot of another dimension, as the store does", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, dimension: "minecraft:the_nether" });
  const outcome = await runtime.protectRegion({ ...HOUSE_BOX, land: 1 });
  assert.deepEqual(outcome, { status: "failed", error: NOT_A_PLOT(1) });
  assert.equal(runtime.areas.length, 1);
});

test("the fake refuses a built box whose land is a plain box, not a plot", async () => {
  const runtime = new FakeRuntime();
  const box = await runtime.protectRegion({ ...HOUSE_BOX, label: "old box", min: { x: 40, y: 64, z: 40 }, max: { x: 41, y: 65, z: 41 } });
  if (box.status !== "succeeded") assert.fail(box.error);
  assert.deepEqual(await runtime.protectRegion({ ...HOUSE_BOX, land: box.area.regionId }), { status: "failed", error: NOT_A_PLOT(box.area.regionId) });
});

test("the fake finds the box already stored for the owner in this dimension only: the same box in another dimension is a new row", async () => {
  const runtime = new FakeRuntime();
  const [plot] = runtime.seedLand({ home: ORIGIN, dimension: "minecraft:the_nether" });
  const sameBoxHere = await runtime.protectRegion({ min: plot!.min, max: plot!.max, label: "overworld box", reason: "Keep it." });
  if (sameBoxHere.status !== "succeeded") assert.fail(sameBoxHere.error);
  assert.notEqual(sameBoxHere.area.regionId, plot!.regionId, "the nether plot is not this box");
  assert.equal(runtime.areas.length, 2);
});

test("places touch the land by any plot of it: a farm beside a pen's east face is offered though it misses the home", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(2, "pen", { x: 0, y: 64, z: 18 }, "Ayla", 1)];
  const places = placesOf(areas);
  assert.ok(placeOf(places, 2, "east")?.spots.some((spot) => spot.x === 14 && spot.z === 17), "a farm at 14 17 shares 13 blocks with the pen's east face: east of the pen");
  assert.ok(!places.filter((place) => place.beside.regionId === 1).some((place) => place.spots.some((spot) => spot.x === 14 && spot.z === 17)), "it shares nothing with the home");
  for (const place of places) assert.equal(new Set(place.spots.map((spot) => `${spot.x},${spot.z}`)).size, place.spots.length, "no centre twice in a place");
});

test("two lands equally near the bot: the land of the lower region id is the nearest", () => {
  const plots = ownPlots([plotRow(1, "home", { x: 0, y: 64, z: 0 }, "Ayla"), plotRow(2, "home", { x: 40, y: 64, z: 0 }, "Ayla")], "Ayla", DIM);
  assert.deepEqual(landNear(plots, { x: 20, y: 64, z: 0 }).map((plot) => plot.regionId), [1]);
});

/** A runtime with a home (and pens), a survey in its context, the spots each `choose` was offered. */
function surveyed(pens: readonly Position[] = [], standing: Position = ORIGIN) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens });
  runtime.snapshot = { ...runtime.snapshot, position: standing };
  const landSurvey = new LandSurvey();
  const context = contextFor(runtime, { landSurvey });
  const offered: Position[][] = [];
  const take = async (spots: readonly Position[]) => {
    offered.push([...spots]);
    return { centre: spots[0]! };
  };
  const refuse = async (spots: readonly Position[]) => {
    offered.push([...spots]);
    return { refused: "the ground is water" };
  };
  const landOf = async () => landNear(ownPlots(await runtime.protectedRegions(), "self", DIM), ORIGIN);
  return { runtime, context, landSurvey, offered, take, refuse, landOf };
}

test("findPlot judges a stale land: its refusal line gives the counts and lacks the refused place", async () => {
  const { context, refuse } = surveyed();
  const result = await findPlot(context, "farm", {}, refuse);
  assert.ok("refused" in result);
  assert.match(result.refused, /^the ground is water; room for a farm: .*\(flat\)/u);
  assert.doesNotMatch(result.refused, /unread/u);
  // The first place of the line (north of the home) held: not offered again in the line.
  assert.doesNotMatch(result.refused, /\bnorth of your home/u);
});

test("with no place named the line's first place is taken, on flat ground too, wherever the bot stands", async () => {
  const { context, offered, take } = surveyed([], { x: 30, y: 64, z: 0 });
  const result = found(await findPlot(context, "farm", {}, take));
  assert.equal(sideOf({ ...result.land[0]! }, offered[0]![0]!), "north");
});

test("after a refusal with no place named, the next step with none takes another place", async () => {
  const { context, offered, take, refuse, landOf } = surveyed();
  await findPlot(context, "farm", {}, refuse);
  await findPlot(context, "farm", {}, take);
  const [home] = await landOf();
  assert.notEqual(sideOf(home!, offered[1]![0]!), sideOf(home!, offered[0]![0]!));
});

test("a refusal with no place named holds only the first spot's places", async () => {
  const { context, landSurvey, refuse, landOf } = surveyed();
  await findPlot(context, "farm", {}, refuse);
  const [home] = await landOf();
  const held = PLOT_SIDES.filter((side) => landSurvey.held("farm", { beside: home!, side }));
  assert.deepEqual(held, ["north"]);
});

test("`beside` alone takes the least work of that plot, and `side` alone keeps the plot order", async () => {
  const { runtime, context, offered, take, landOf } = surveyed([{ x: 18, y: 64, z: 3 }]);
  // 3 high north of the pen: its north places cost, its others are flat.
  for (let x = 13; x <= 27; x += 1) for (let y = 64; y <= 66; y += 1) for (let z = -15; z <= -9; z += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  await findPlot(context, "farm", { beside: "pen" }, take);
  const [home, pen] = await landOf();
  assert.notEqual(sideOf(pen!, offered[0]![0]!), "north");
  await findPlot(context, "farm", { side: "north-east" }, take);
  assert.equal(sideOf(home!, offered[1]![0]!), "north-east");
});

test("findPlot's judge knows what a hoe failed on: ground of that soil is no counted place", async () => {
  const { runtime, context, landSurvey, take, landOf } = surveyed();
  runtime.blockTags = { ...runtime.blockTags, podzol: ["dirt"] };
  for (let x = 13; x <= 21; x += 1) for (let z = -12; z <= 12; z += 1) runtime.world.set(`${x},63,${z}`, "podzol");
  const soil = new TillFacts();
  for (let place = 0; place < 8; place += 1) soil.failed("podzol", { x: place * 64, z: 0 });
  await findPlot({ ...context, soil }, "farm", {}, take);
  const [home] = await landOf();
  assert.equal(landSurvey.work("farm", home!.landId).filter((row) => row.side === "east").length, 0);
});

test("a judge that fails still leaves a refusal naming the places, unread, without the held ones", async () => {
  const { runtime, context, refuse } = surveyed();
  runtime.surfaceIn = async () => { throw new Error("view_blocks timed out"); };
  const result = await findPlot(context, "farm", {}, refuse);
  assert.ok("refused" in result);
  assert.match(result.refused, /^the ground is water; room for a farm: .*\(unread\)/u);
  assert.doesNotMatch(result.refused, /\bnorth of your home/u);
});

test("an unread place named and refused is held", async () => {
  const { runtime, context, landSurvey, refuse, landOf } = surveyed();
  runtime.surfaceIn = async () => new Map();
  await findPlot(context, "farm", { beside: "home", side: "east" }, refuse);
  const [home] = await landOf();
  assert.equal(landSurvey.held("farm", { beside: home!, side: "east" }), true);
});

test("an unread place of a plot 8 rows above the nearest one gets that plot's row", async () => {
  const { runtime, context, offered, take } = surveyed([{ x: 18, y: 72, z: 3 }]);
  runtime.surfaceIn = async () => new Map();
  await findPlot(context, "farm", { beside: "pen" }, take);
  assert.ok(offered[0]!.every((spot) => spot.y === 72), JSON.stringify(offered[0]!.slice(0, 3)));
});

test("an unnoted farm plot is offered alone when no spot is free", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] });
  // Someone else's ground all around the land: no spot anywhere.
  runtime.areas.push({ regionId: 90, label: "Tom's", owner: "Tom", min: { x: -60, y: 0, z: 24 }, max: { x: 60, y: 100, z: 60 }, dimension: DIM },
    { regionId: 91, label: "Tom's", owner: "Tom", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 100, z: -12 }, dimension: DIM },
    { regionId: 92, label: "Tom's", owner: "Tom", min: { x: -60, y: 0, z: -11 }, max: { x: -12, y: 100, z: 23 }, dimension: DIM },
    { regionId: 93, label: "Tom's", owner: "Tom", min: { x: 24, y: 0, z: -11 }, max: { x: 60, y: 100, z: 23 }, dimension: DIM },
    { regionId: 94, label: "Tom's", owner: "Tom", min: { x: -11, y: 0, z: 12 }, max: { x: 23, y: 100, z: 23 }, dimension: DIM },
    { regionId: 95, label: "Tom's", owner: "Tom", min: { x: 12, y: 0, z: -11 }, max: { x: 23, y: 100, z: -8 }, dimension: DIM });
  const offered: Position[][] = [];
  const result = await findPlot(contextFor(runtime, { farms: [] }), "farm", {}, async (spots) => {
    offered.push([...spots]);
    return { centre: spots[0]! };
  });
  assert.deepEqual(found(result).centre, { x: 17, y: 64, z: 0 });
  assert.deepEqual(offered, [[{ x: 17, y: 64, z: 0 }]]);
});

test("reserving a plot makes the survey stale, releasing it takes its places out", async () => {
  const { context, landSurvey, take, landOf } = surveyed();
  await findPlot(context, "farm", {}, take);
  const [home] = await landOf();
  const reserved = await protectPlot(context, "pen", { x: 18, y: 64, z: 3 }, "pen", "Keep my pen.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  assert.equal(landSurvey.isStale("farm", home!.landId), true);
  await findPlot(context, "farm", {}, take);
  assert.ok(landSurvey.work("farm", home!.landId).some((row) => row.beside.regionId === reserved.plot.regionId));
  await releasePlot(context, reserved.plot);
  assert.ok(landSurvey.work("farm", home!.landId).every((row) => row.beside.regionId !== reserved.plot.regionId));
});

test("a farm the bot already noted is not offered first again: the list starts with a spot, and the noted farm is not in it", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] });
  const noted: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 17, y: 64, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
  const offered: Position[][] = [];
  const choose = async (spots: readonly Position[]) => {
    offered.push([...spots]);
    return { centre: spots[0]! };
  };
  const result = found(await findPlot(contextFor(runtime, { farms: [noted] }), "farm", {}, choose));
  assert.ok(!offered[0]?.some((spot) => spot.x === 17 && spot.z === 0), "the noted farm is not offered");
  assert.ok(!(result.centre.x === 17 && result.centre.z === 0), "the noted farm is not chosen again");
});

test("an own plain box blocks a farm spot unless it holds the whole plot: one block short on any edge blocks it", () => {
  const shorter: [string, Position, Position][] = [
    ["x min", { x: 12, y: 60, z: -6 }, { x: 23, y: 74, z: 6 }],
    ["x max", { x: 11, y: 60, z: -6 }, { x: 22, y: 74, z: 6 }],
    ["y min", { x: 11, y: 61, z: -6 }, { x: 23, y: 74, z: 6 }],
    ["y max", { x: 11, y: 60, z: -6 }, { x: 23, y: 73, z: 6 }],
    ["z min", { x: 11, y: 60, z: -5 }, { x: 23, y: 74, z: 6 }],
    ["z max", { x: 11, y: 60, z: -6 }, { x: 23, y: 74, z: 5 }],
  ];
  for (const [edge, min, max] of shorter) {
    assert.ok(!eastFarmSpots([plotRow(1, "home", ORIGIN, "Ayla"), boxRow(2, "Ayla", min, max)]).some((spot) => spot.x === 17 && spot.z === 0), `one block short on the ${edge} blocks the spot`);
  }
});

test("a refusal from choose gets the room line of the places in the list's order, at most 6", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  const result = await findPlot(contextFor(runtime), "farm", {}, async () => ({ refused: "the ground is water" }));
  assert.ok("refused" in result);
  assert.equal(result.refused, "the ground is water; room for a farm: north of your home (unread), north-east of your home (unread), east of your home (unread), south-east of your home (unread), south of your home (unread), south-west of your home (unread)");
});

test("an old home refused for the land limit gets the store's refusal and no way-out suffix of its own", async () => {
  const runtime = new FakeRuntime();
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const result = await findPlot(contextFor(runtime, { home: () => homeAt(DOOR) }), "farm", {}, firstSpot);
  assert.ok("refused" in result);
  assert.equal(result.refused, `your home has no plot: ${protectRegionOutcomes.landLimitReached()}`);
});

test("a home plot reserved before a farm is refused: the next find reserves no second home and still finds the land", async () => {
  const runtime = new FakeRuntime();
  const context = contextFor(runtime, { home: () => homeAt(DOOR) });
  const refusing = await findPlot(context, "farm", {}, async () => ({ refused: "the ground is water" }));
  assert.ok("refused" in refusing);
  const next = found(await findPlot(context, "farm", {}, firstSpot));
  assert.equal(runtime.plotRequests.filter((request) => request.kind === "home").length, 1);
  assert.deepEqual(next.land.map((plot) => plot.kind), ["home"]);
});

test("a released home plot is reserved again as a new plot", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const first = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in first) assert.fail(first.refused);
  assert.equal((await releasePlot(context, first.plot)).status, "done");
  assert.equal(areas.length, 0);
  const again = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in again) assert.fail(again.refused);
  assert.equal(again.created, true);
  assert.equal(runtime.areas.length, 1);
});

test("a plot released after its land's first plot left still takes its built box: the land was handed on", async () => {
  const runtime = new FakeRuntime();
  const [home, farm] = runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] }) as [Plot, Plot];
  const context = contextFor(runtime, { areas: [] });
  const built = await protectBuilt(context, farm, { min: { x: 15, y: 64, z: -2 }, max: { x: 19, y: 67, z: 2 } }, "shed", "Keep my shed.");
  assert.equal(built.status, "succeeded");
  assert.equal((await releasePlot(context, home)).status, "done");
  assert.equal((await releasePlot(context, farm)).status, "done");
  assert.deepEqual(runtime.areas, [], "the shed goes with its farm plot");
});

test("a plot whose row is already gone still takes its built boxes, found by the land the plot was kept with", async () => {
  const runtime = new FakeRuntime();
  const [, farm] = runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] }) as [Plot, Plot];
  const context = contextFor(runtime, { areas: [] });
  await protectBuilt(context, farm, { min: { x: 15, y: 64, z: -2 }, max: { x: 19, y: 67, z: 2 } }, "shed", "Keep my shed.");
  await runtime.unprotectRegion(farm.regionId);
  const released = await releasePlot(context, farm);
  assert.equal(released.status, "done");
  assert.deepEqual(runtime.areas.map((area) => area.regionId), [1], "only the home is left");
});

test("a release that fails half way is finished by the next release", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const reserved = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  await protectBuilt(context, reserved.plot, { min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 } }, "house", "Build my house.");
  const unprotect = runtime.unprotectRegion.bind(runtime);
  let calls = 0;
  runtime.unprotectRegion = async (regionId) => {
    calls += 1;
    if (calls === 2) return { status: "failed", error: "[REGION_NOT_FOUND] There is no protected region #2." };
    return unprotect(regionId);
  };
  const half = await releasePlot(context, reserved.plot);
  assert.equal(half.status, "failed");
  assert.equal(areas.length, 1);
  assert.equal((await releasePlot(context, reserved.plot)).status, "done");
  assert.equal(areas.length, 0);
  assert.equal(runtime.areas.length, 0);
});

test("buildLevel of a farm at size 9: the water's 9 x 9 field, at the level above the water, with the water's cell placed later and the lower rule on its row", () => {
  const built = buildLevel("farm", { x: 0, y: 64, z: 0 }, 9);
  assert.deepEqual(built.zone, { minX: -4, maxX: 4, minZ: -4, maxZ: 4 });
  assert.equal(built.level, 65);
  assert.equal(built.options.below, 1);
  assert.equal(built.options.fillWith, "dirt");
  assert.deepEqual([...(built.options.placedLater ?? [])], ["0,64,0"]);
  assert.deepEqual(built.options.oneLower?.water, { x: 0, z: 0 });
  assert.equal(built.options.oneLower?.newCells, true);
});

test("buildLevel of a farm: a given soil test is the one it uses; without one, farmland or a dirt-tagged block is soil and stone is not", () => {
  const given = buildLevel("farm", ORIGIN, 9, (name) => name === "podzol").options.oneLower?.isSoil;
  assert.equal(given?.("podzol", []), true);
  assert.equal(given?.("farmland", []), false);
  const fallback = buildLevel("farm", ORIGIN, 9).options.oneLower?.isSoil;
  assert.equal(fallback?.("farmland", []), true);
  assert.equal(fallback?.("podzol", ["dirt"]), true);
  assert.equal(fallback?.("stone", ["stone"]), false);
});

test("buildLevel of a pen at size 9 is centred on its middle, wherever the middle is: the 13 x 13 columns at the middle's level, with the levelling's own fill", () => {
  const built = buildLevel("pen", { x: 10, y: 70, z: -3 }, 9);
  assert.deepEqual(built.zone, { minX: 4, maxX: 16, minZ: -9, maxZ: 3 });
  assert.equal(built.level, 70);
  assert.deepEqual(built.options, { below: 1 });
});

test("a built box stored with no land, when its second protect with the plot's land fails, is protected alone again: the store keeps the box", async () => {
  const runtime = new FakeRuntime();
  const [, farm] = runtime.seedLand({ home: ORIGIN, farms: [{ x: 17, y: 64, z: 0 }] }) as [Plot, Plot];
  const box = { min: { x: 15, y: 64, z: -2 }, max: { x: 19, y: 67, z: 2 } };
  assert.equal((await runtime.protectRegion({ ...box, label: "shed", reason: "Keep my shed." })).status, "succeeded");
  const protect = runtime.protectRegion.bind(runtime);
  const requests: Array<{ land?: number }> = [];
  runtime.protectRegion = async (request) => {
    requests.push(request);
    // The store's answer to a built box joined to a land that is no plot of its owner (`protect_region` contract); not a land-limit text.
    if (requests.length === 2 && request.land !== undefined) return { status: "failed", error: protectRegionOutcomes.landNotPlot(request.land) };
    return protect(request);
  };
  const context = contextFor(runtime, { areas: [] });
  const built = await protectBuilt(context, farm, box, "shed", "Keep my shed.");
  assert.equal(built.status, "succeeded");
  assert.equal(requests.length, 3, "the first protect, the one with the land (refused), the box alone");
  assert.equal(requests[2]?.land, undefined, "the box alone: no land");
  assert.equal(runtime.areas.filter((area) => area.label === "shed").length, 1, "one box stored");
});

test("a farm step refused twice on a stone or water home names no place to try: no room line (plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  for (const name of ["stone", "water"] as const) {
    const { runtime, context, refuse } = surveyed();
    for (let x = -32; x <= 31; x += 1) for (let z = -32; z <= 31; z += 1) runtime.world.set(`${x},63,${z}`, name);
    for (let step = 0; step < 2; step += 1) {
      const result = await findPlot(context, "farm", {}, refuse);
      assert.ok("refused" in result, name);
      assert.doesNotMatch(result.refused, /room for a farm/u, `${name}, step ${step}`);
    }
  }
});

// The village flag (collaboration S1, plan 2026-12-23-collab-s1-move-in T2): a flagged row keeps it through a note into
// the context's areas and into the plot rule; an ordinary row has no flag.
const VILLAGE_ROW = [1, "Dirk farm", "Dirk", 17, 60, -6, 29, 74, 6, "overworld", "farm", 23, 64, 0, null, 1] as const;

test("the village and seen flags reach the plot rule and the noted areas; an ordinary row has no flag key (T4a)", () => {
  const village = protectedAreaOfRow(VILLAGE_ROW);
  const ordinary = protectedAreaOfRow([...VILLAGE_ROW.slice(0, 15), 0]);
  const areas: ProtectedArea[] = [];
  noteArea(contextFor(new FakeRuntime(), { areas }), village);
  assert.equal(areas[0]?.village, true);
  assert.equal(ruleRow(areas[0]!, DIM).village, true);
  assert.equal("village" in ruleRow(ordinary, DIM), false);
  const seen = protectedAreaOfRow([...VILLAGE_ROW, 1]);
  assert.equal(ruleRow(seen, DIM).seen, true);
  assert.equal("seen" in ruleRow(ordinary, DIM), false);
});

// Farm and pen places keep their distance from another's land (spec D8, plan 2026-12-23-collab-s1c-zone-known Task 4b-1).
// A base of another is a plot row, or a seen row; a village row, a levelling margin and a plain unseen box are not bases.
// A seen box whose west face is `minX` lies 24 + gap blocks east of a farm spot at x 17 (its box x 11..23).
function seenBox(minX: number, owner = "Tom"): ProtectedArea {
  return { ...boxRow(2, owner, { x: minX, y: 60, z: -6 }, { x: minX + 6, y: 70, z: 6 }), seen: true };
}

test("a seen row 60 blocks away from a farm spot: 59 free blocks keeps the spot out, 60 lists it", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  assert.ok(!eastFarmSpots([home, seenBox(24 + 59)]).some((spot) => spot.x === 17 && spot.z === 0), "59 free blocks");
  assert.ok(eastFarmSpots([home, seenBox(24 + 60)]).some((spot) => spot.x === 17 && spot.z === 0), "60 free blocks");
});

test("a plot row of another (a told home) keeps its zone too: its farm spot at 59 free blocks is out", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const tomsHome = plotRow(2, "home", { x: 93, y: 64, z: 0 }, "Tom");
  assert.ok(!eastFarmSpots([home, tomsHome]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("a plain unseen box and a levelling margin of another are not bases: their spot at 59 free blocks stays listed", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const margin: ProtectedArea = { ...boxRow(2, "Tom", { x: 83, y: 56, z: -6 }, { x: 89, y: 70, z: 6 }), label: "leveling 9x9" };
  assert.ok(eastFarmSpots([home, boxRow(3, "Tom", { x: 83, y: 60, z: -6 }, { x: 89, y: 70, z: 6 })]).some((spot) => spot.x === 17 && spot.z === 0));
  assert.ok(eastFarmSpots([home, margin]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("a village row is not a base: its spot at 59 free blocks is listed", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const village: ProtectedArea = { ...seenBox(83), village: true };
  assert.ok(eastFarmSpots([home, village]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("a seen farm touching own home is not a zone: its east spot at the home stays listed", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const farm: ProtectedArea = { ...plotRow(2, "farm", { x: 0, y: 64, z: -17 }, "Tom"), seen: true };
  assert.ok(eastFarmSpots([home, farm]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("a seen farm touching a told village home is that village's: the spot 46 free blocks from it stays listed", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const villageHome: ProtectedArea = { ...plotRow(2, "home", { x: 93, y: 64, z: 0 }, "Tom"), village: true };
  const farm: ProtectedArea = { ...plotRow(3, "farm", { x: 76, y: 64, z: 0 }, "Tom"), seen: true };
  assert.ok(eastFarmSpots([home, villageHome, farm]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("a seen farm sharing 3 blocks of a side with a told village home is still a base: its spot 46 free blocks away is out", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const villageHome: ProtectedArea = { ...plotRow(2, "home", { x: 93, y: 64, z: 0 }, "Tom"), village: true };
  const farm: ProtectedArea = { ...plotRow(3, "farm", { x: 76, y: 64, z: -14 }, "Tom"), seen: true };
  assert.ok(!eastFarmSpots([home, villageHome, farm]).some((spot) => spot.x === 17 && spot.z === 0));
});

test("the zone's limit is the whole land's: a farm spot 31 free blocks from the seen row stays listed, as the home is 30 from it", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), plotRow(2, "farm", { x: 0, y: 64, z: -17 }, "Ayla"), seenBox(41)];
  assert.ok(placesOf(areas).some((place) => place.spots.some((spot) => spot.x === 3 && spot.z === -30)), "farm spot at x 3, z -30");
});

test("home places are not bound by the zone: the same home places with and without a seen row 30 blocks west", () => {
  const home = plotRow(1, "home", ORIGIN, "Ayla");
  const west: ProtectedArea = { ...boxRow(2, "Tom", { x: -47, y: 60, z: -6 }, { x: -41, y: 70, z: 6 }), seen: true };
  const homePlaces = (areas: readonly ProtectedArea[]) => plotPlaces("home", ownPlots(areas, "Ayla", DIM), areas, ORIGIN, "Ayla");
  assert.ok(homePlaces([home]).length > 0);
  assert.deepEqual(homePlaces([home, west]), homePlaces([home]));
});

test("a zone's refusal quotes the owner's name the way the farm's sign does: a quote in the name is escaped", () => {
  const inTheWay = { areas: [], boxes: [], zones: [seenBox(41, 'T"om')] };
  assert.equal(noRoomWhy("Ayla", inTheWay, []), `; too close to "T\\"om"'s land (a new farm, pen or warehouse keeps 60 free blocks from it)`);
  // One owner once, however a row spells the name's letters.
  const twice = { ...inTheWay, zones: [seenBox(41, "Tom"), { ...seenBox(41, "tom"), regionId: 3 }] };
  assert.equal(noRoomWhy("Ayla", twice, []), `; too close to "Tom"'s land (a new farm, pen or warehouse keeps 60 free blocks from it)`);
});

test("a seen row from x 41 on, 30 free blocks east of the home: the west side and a north spot at x 4 are listed; east and north x 5 are not", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla"), seenBox(41)];
  const places = placesOf(areas);
  const spotAt = (side: PlotSide, x: number, z: number): boolean => placeOf(places, 1, side)?.spots.some((spot) => spot.x === x && spot.z === z) ?? false;
  assert.ok(spotAt("west", -17, 0), "west: gap 51");
  assert.ok(spotAt("north", 4, -17), "north at x 4: gap 30, not nearer than the home");
  assert.ok(!spotAt("east", 17, 0), "east: gap 17");
  assert.ok(!spotAt("north", 5, -17), "north at x 5: gap 29");
});

test("a left-out place named by beside and side gets the room line, and another side works", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push({ ...seenBox(41), regionId: 2 });
  const context = contextFor(runtime);
  const east = await findPlot(context, "farm", { beside: "home", side: "east" }, firstSpot);
  assert.ok("refused" in east, "the east side is left out");
  assert.match(east.refused, /west/u, "the room line names the sides that have room");
  assert.doesNotMatch(east.refused, /too close/u, "a named place gets today's refusal, not the zone's words");
  const west = await findPlot(context, "farm", { beside: "home", side: "west" }, firstSpot);
  assert.ok(!("refused" in west), "the west side works");
});

test("rows 30 free blocks from the home on all four sides: no place, 'too close to', never 'in the way'", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  runtime.areas.push(
    { ...seenBox(41), regionId: 2 },
    { ...boxRow(3, "Tom", { x: -47, y: 60, z: -6 }, { x: -41, y: 70, z: 6 }), seen: true },
    { ...boxRow(4, "Tom", { x: -6, y: 60, z: -47 }, { x: 6, y: 70, z: -41 }), seen: true },
    { ...boxRow(5, "Tom", { x: -6, y: 60, z: 41 }, { x: 6, y: 70, z: 47 }), seen: true },
  );
  const result = await findPlot(contextFor(runtime), "farm", {}, async () => ({ refused: "not offered" }), false, (inTheWay) => noRoomWhy("self", inTheWay, []));
  assert.ok("refused" in result);
  assert.match(result.refused, /too close to "Tom"'s land \(a new farm, pen or warehouse keeps 60 free blocks from it\)/u);
  assert.doesNotMatch(result.refused, /in the way/u);
});

/** A small starter home's 9 x 9 plot row at `centre`, as the store keeps it (spec 2026-12-24-small-homes D7). */
function smallHomeRow(regionId: number, owner: string, centre: Position): ProtectedArea {
  const box = plotBox("home", centre, true);
  return { regionId, label: "home", owner, min: box.min, max: box.max, plot: { kind: "home", centre }, landId: null, dimension: DIM };
}

// The east reach of a farm or pen beside a plot: the plot's half, the kind's half, one block between (farm beside small: 4 + 6 + 1).
const EAST_REACH_CASES = [
  { name: "a farm beside a small home's plot", kind: "farm" as const, areas: [smallHomeRow(1, "Ayla", ORIGIN)], reach: 11 },
  { name: "a pen beside a small home's plot", kind: "pen" as const, areas: [smallHomeRow(1, "Ayla", ORIGIN)], reach: 12 },
  { name: "a farm beside a normal home's plot, as before", kind: "farm" as const, areas: [plotRow(1, "home", ORIGIN, "Ayla")], reach: 17 },
];

test("a farm or pen beside a plot reaches by that plot's own half: 11 and 12 beside a small home, 17 beside a normal one", () => {
  for (const row of EAST_REACH_CASES) {
    const spots = plotPlaces(row.kind, ownPlots(row.areas, "Ayla", DIM), row.areas, ORIGIN, "Ayla").flatMap((place) => place.spots);
    assert.equal(Math.max(...spots.map((spot) => spot.x)), row.reach, row.name);
  }
});

test("a small home's 9 x 9 plot overlaps a normal home's plot 14 blocks off and touches it at 15; a normal home 15 blocks off still overlaps that plot", () => {
  const areas = [plotRow(1, "home", ORIGIN, "Ayla")];
  const door = (x: number): Position => ({ x, y: 64, z: 0 });
  assert.ok(homePlotClash(areas, "Ayla", DIM, door(14), true), "a small home 14 blocks off overlaps the normal plot");
  assert.equal(homePlotClash(areas, "Ayla", DIM, door(15), true), undefined, "a small home 15 blocks off only touches it");
  assert.ok(homePlotClash(areas, "Ayla", DIM, door(15)), "a normal home 15 blocks off overlaps the normal plot");
});

/** A starter house (`small-home-europe`) on `door`: the home record an old home keeps for it. */
function starterHomeAt(door: Position): HomeRecord {
  const home = homeAt(door);
  return { ...home, house: { template: "small-home-europe", family: "europe", door, facing: "north", materials: {} } };
}

const OLD_HOME_ASK_CASES = [
  { name: "an old starter home with no plot asks for its 9 x 9 plot", home: starterHomeAt(DOOR), small: true as const },
  { name: "an old classic home with no plot asks for the normal 21 x 21 plot, as before", home: homeAt(DOOR), small: undefined },
];

test("an old home with no plot asks for its door's plot: 9 x 9 for a starter house, the normal one for any other", async () => {
  for (const row of OLD_HOME_ASK_CASES) {
    const runtime = new FakeRuntime();
    await findPlot(contextFor(runtime, { home: () => row.home }), "farm", {}, firstSpot);
    assert.equal(runtime.plotRequests[0]?.kind, "home", row.name);
    assert.equal(runtime.plotRequests[0]?.small, row.small, row.name);
  }
});
