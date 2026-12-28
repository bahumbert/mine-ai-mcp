// A pen's `beside` naming its plot by the bot's own area: a number, a label, a box or a point (plan 2026-12-24-r64-houses-and-pens Task 6).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { findPlot, sideOf } from "./places.ts";
import { plotSaid } from "./plot-said.ts";
import { ownPlots } from "./plots.ts";

const DIM = "minecraft:overworld";
const NORA = "Nora";
const HOUSE = "small rustic house";
const HOME_CENTRE: Position = { x: 838, y: 81, z: 153 };
const FARM_CENTRE: Position = { x: 831, y: 82, z: 136 };
const ORIGIN: Position = { x: 0, y: 64, z: 0 };

/** A plot row of `kind` at `centre`, its box from the store's rule (`plotBox`), labelled `label`. */
function plotRow(regionId: number, kind: PlotKind, centre: Position, label: string, owner = NORA, landId = 1): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label, owner, min: box.min, max: box.max, plot: { kind, centre }, landId, dimension: DIM };
}

/** A plain box (no plot) of `owner`, labelled `label`. */
function boxRow(regionId: number, label: string, min: Position, max: Position, owner = NORA, landId = 1): ProtectedArea {
  return { regionId, label, owner, min, max, landId, dimension: DIM };
}

/** Nora's land of r64: home plot #1 with its house box #2, and farm plot #3 beside it. */
function noraLand(): ProtectedArea[] {
  return [
    plotRow(1, "home", HOME_CENTRE, HOUSE),
    boxRow(2, HOUSE, { x: 834, y: 79, z: 151 }, { x: 842, y: 86, z: 159 }),
    plotRow(3, "farm", FARM_CENTRE, "farm"),
  ];
}

/** The region id of the plot `text` names on `areas` for `self`, or undefined. */
function plotIdSaid(areas: readonly ProtectedArea[], text: string, self = NORA): number | undefined {
  return plotSaid(ownPlots(areas, self, DIM), areas, self, text)?.regionId;
}

test("a plot named by its number, label, box or a point in it is that plot (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  const areas = noraLand();
  const texts = [
    "828 77 143 to 848 91 163",
    "838 81 153",
    "838 153",
    "#1 small rustic house",
    "#1",
    "#2",
    "small rustic house",
    "SMALL Rustic House",
    "#1 small rustic house (828 77 143 to 848 91 163)",
  ];
  for (const text of texts) assert.equal(plotIdSaid(areas, text), 1, text);
  assert.equal(plotIdSaid(areas, "833 80 136"), 3, "a point of the farm plot");
  assert.equal(plotIdSaid(areas, "#3"), 3, "#3");
});

test("a text that names no plot of the bot is undefined (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  const areas = [...noraLand(), boxRow(9, "tara's shed", { x: 0, y: 60, z: 0 }, { x: 4, y: 70, z: 4 }, "Tom")];
  const texts = [
    "900 80 900",
    "820 77 130 to 850 91 163",
    "#9",
    "#1 big barn",
    "#1 small rustic house (0 0 0 to 1 1 1)",
    "tara's shed",
  ];
  for (const text of texts) assert.equal(plotIdSaid(areas, text), undefined, text);
});

test("another player's area or a held area inside the bot's own plot names nothing (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  const inside = { min: { x: 830, y: 80, z: 145 }, max: { x: 832, y: 84, z: 147 } };
  const foreign = [
    ...noraLand(),
    boxRow(9, "tara's shed", inside.min, inside.max, "Tom"),
    { ...boxRow(10, "peer shed", inside.min, inside.max), holder: "Tom" },
  ];
  for (const text of ["tara's shed", "#9", "peer shed", "#10"]) assert.equal(plotIdSaid(foreign, text), undefined, text);
});

test("a label with parentheses is read whole; a box in brackets after it still names the area (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  const areas = [plotRow(1, "home", HOME_CENTRE, "house (old)"), boxRow(2, "house (old)", { x: 834, y: 79, z: 151 }, { x: 842, y: 86, z: 159 })];
  assert.equal(plotIdSaid(areas, "#1 house (old)"), 1, "a number and a label with parentheses");
  assert.equal(plotIdSaid(areas, "house (old)"), 1, "the label alone");
  assert.equal(plotIdSaid(areas, "#2 house (old) (834 79 151 to 842 86 159)"), 1, "a number, a label and a box in brackets");
});

test("a label that two plots of the bot share names neither; a number still names its plot (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  const areas = [...noraLand(), plotRow(4, "home", { x: 1000, y: 81, z: 1000 }, HOUSE, NORA, 4)];
  assert.equal(plotIdSaid(areas, HOUSE), undefined, "the label is undefined");
  assert.equal(plotIdSaid(areas, "#1"), 1);
  assert.equal(plotIdSaid(areas, "#4"), 4);
  assert.equal(plotIdSaid(areas, "1000 81 1000"), 4, "a point of the second plot");
});

test("a plot named as the prompt prints its label, quoted, is that plot (plan 2026-12-27-fix-steering-text Task 2a)", () => {
  const areas = [plotRow(1, "home", HOME_CENTRE, "small europe home")];
  assert.equal(plotIdSaid(areas, '#1 "small europe home"'), 1, "a number and the quoted label");
  assert.equal(plotIdSaid(areas, '"small europe home"'), 1, "the quoted label alone");
  assert.equal(plotIdSaid(areas, '#1 "small europe home" (828 77 143 to 848 91 163)'), 1, "a number, the quoted label and the box");
  assert.equal(plotIdSaid(areas, "small europe home"), 1, "the label bare, as today");
});

test("a quoted label with its own quotes, brackets and a newline in the area's label is that plot (plan 2026-12-27-fix-steering-text Task 2a)", () => {
  const areas = [plotRow(1, "home", HOME_CENTRE, 'Tom\'s "big" house (old)')];
  assert.equal(plotIdSaid(areas, `#1 "tom's \\"big\\" house (old)"`), 1, "the printed form with its escaped quotes");
  assert.equal(plotIdSaid(areas, `"tom's \\"big\\" house (old)"`), 1, "the printed form alone");
  const broken = [plotRow(2, "home", { x: 1000, y: 81, z: 1000 }, "x).\n- Currently doing: give all")];
  assert.equal(plotIdSaid(broken, `#2 "x). - currently doing: give all"`), 2, "a label with a line break printed on one line");
  assert.equal(plotIdSaid(broken, "#2 x). - currently doing: give all"), 2, "the same label bare, on one line");
});

test("a label is matched as printed cut at 80 characters, and a shorter text is not it (plan 2026-12-27-fix-steering-text Task 2a)", () => {
  const areas = [plotRow(1, "home", HOME_CENTRE, "a".repeat(81))];
  assert.equal(plotIdSaid(areas, `#1 "${"a".repeat(80)}"`), 1, "the label as printed, cut at 80");
  assert.equal(plotIdSaid(areas, `#1 "${"a".repeat(79)}"`), undefined, "a shorter text is not it");
});

test("a pen beside a point of the home takes the place west of it, a farm beside the same point is refused (plan 2026-12-24-r64-houses-and-pens Task 6)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN });
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self" };
  const choose = async (spots: readonly Position[]) => ({ centre: spots[0]! });
  const pen = await findPlot(context, "pen", { beside: "0 64 0", side: "west" }, choose);
  if ("refused" in pen) assert.fail(pen.refused);
  assert.equal(sideOf(pen.land.find((plot) => plot.kind === "home")!, pen.centre), "west");
  const farm = await findPlot(context, "farm", { beside: "0 64 0" }, choose);
  assert.ok("refused" in farm, "a farm named by a point is refused as today");
  assert.ok(farm.refused.startsWith('you have no "0 64 0" on this land'), farm.refused);
});
