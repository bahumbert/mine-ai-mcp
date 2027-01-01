// The shapes and the worlds the village wall tests are built from: wall-line, wall-gates, wall-read, wall-old and skills/wall tests.
import assert from "node:assert/strict";
import { kindOf } from "../../../src/actions/view-blocks/view-blocks.js";
import { protectRegionOutcomes } from "../../../src/actions/protect-region/contract.ts";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.js";
import { tagsOf } from "../../../src/world/block-tags.js";
import { plotBox, type PlotBox, type PlotKind, sameOwner } from "../../../src/world/plots.ts";
import type { HomeRecord } from "../mind.ts";
import { blockKindSchema } from "../runtime-blocks.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { ProtectedArea } from "../runtime-types.ts";
import { FakeRuntime } from "../testing.ts";
import type { BuiltCell } from "./notes.ts";
import { type Column, range } from "./wall-line.ts";
import { newWallMemo, type WallMemo } from "./wall-memo.ts";
import { readWall } from "./wall-read.ts";
import type { WallFacts } from "./wall-runs.ts";
import type { WallContext } from "./wall-site.ts";

export const HOST: { x: number; y: number; z: number } = { x: 0, y: 64, z: 0 };
export const SELF = "bot";
export const DIM = "overworld";

/** The column keys of a list, for set comparisons. */
export function keys(columns: readonly Column[]): string[] {
  return columns.map((column) => `${column.x},${column.z}`).sort();
}

/** A home plot box at `centre`, its columns as the wall reads them. */
export function home(centre: { x: number; y: number; z: number }): PlotBox {
  return plotBox("home", centre);
}

/** A flat box from x0..x1 and z0..z1, at height 64 to 67. */
export function box(x0: number, z0: number, x1: number, z1: number): PlotBox {
  return { min: { x: x0, y: 64, z: z0 }, max: { x: x1, y: 67, z: z1 } };
}

const GAME = createFakeBot({ version: "1.21.4" }).bot;

/** Every block name the tests place, with the runtime's game data for 1.21.4. */
const NAMES = [
  "air", "dirt", "cobblestone", "oak_planks", "oak_log", "oak_leaves", "farmland", "wheat", "oak_fence", "oak_fence_gate",
  "oak_door", "chest", "torch", "wall_torch", "poppy", "short_grass", "lantern", "oak_sign", "water", "lava",
  "grass_block", "dirt_path", "coarse_dirt", "stone",
];

/** A flat world: dirt up to the fake's ground (63), air above; each named block answers its game kind and tags. */
export function world(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.blockKindOverrides = Object.fromEntries(NAMES.map((name) => [name, blockKindSchema.parse({ ...kindOf(GAME, name), tags: [] })]));
  runtime.blockTags = Object.fromEntries(NAMES.map((name) => [name, tagsOf(name, "1.21.4")]));
  return runtime;
}

/**
 * A plot row of `owner` as the bot's store holds it: a plot of `kind` centred at `centre`. Another member's is a village row; the
 * bot's own never is (the store refuses one, VILLAGE_OWN_NAME), and asking for one throws.
 */
export function plotRow(owner: string, kind: PlotKind, centre: Position, regionId: number, landId: number, village = !sameOwner(owner, SELF)): ProtectedArea {
  if (village && sameOwner(owner, SELF)) throw new Error(protectRegionOutcomes.villageOwnName(SELF));
  const box = plotBox(kind, centre);
  return { regionId, label: `${owner} ${kind}`, owner, min: box.min, max: box.max, plot: { kind, centre }, landId, dimension: DIM, ...(village && { village: true }) };
}

/** The bot's home at {@link HOST}: its own plot row. */
export const HOME_ROW = plotRow(SELF, "home", HOST, 1, 1);
/** Another member's home against the home's east side: what makes the bot a member, leaving the column 0,-10 as it is. */
export const MEMBER_HOME = plotRow("ana", "home", { x: 21, y: 64, z: 0 }, 90, 2);
/** The smallest village: the bot's home and a member's. */
export const VILLAGE: readonly ProtectedArea[] = [HOME_ROW, MEMBER_HOME];

/** The house as built, inside its plot (a home record holds the house's box, not the plot's). */
export const HOUSE = { min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 } };

/** The bot's home record: the house it calls home, at {@link HOST}, with its box as built. */
export const HOME: HomeRecord = {
  name: "ana", door: HOST, facing: "north", dimension: DIM, min: HOUSE.min, max: HOUSE.max,
  house: { size: "small", style: "medieval", door: HOST, facing: "north", materials: {}, dimension: DIM },
};

/** The old east wall of {@link VILLAGE}: the column of the two homes' shared edge, x 10, z -9..9 (an inner edge). */
export const EAST_WALL: readonly Column[] = range(-9, 9).map((z) => ({ x: 10, z }));

/** Walls the columns 2 high in cobblestone. */
export function wallUp(runtime: FakeRuntime, columns: readonly Column[]): void {
  for (const column of columns) for (const y of [64, 65]) runtime.world.set(areaKey(column.x, y, column.z), "cobblestone");
}

/** The `village_built` cells of columns {@link wallUp} walled: what the bot placed itself. */
export const cellsIn = (columns: readonly Column[]): BuiltCell[] => columns.flatMap((column) => [64, 65].map((y) => ({ x: column.x, y, z: column.z, block: "cobblestone" })));

/** Passes until the wall is complete (at most 12); the pass number stands for the clock. */
export async function readWhole(context: WallContext, memo: WallMemo = newWallMemo()): Promise<WallFacts> {
  let facts: WallFacts | undefined;
  for (let pass = 0; !facts?.complete && pass < 12; pass += 1) facts = await readWall(context, memo, pass);
  assert.ok(facts?.complete, "the wall is complete within 12 passes");
  return facts;
}

/** A structure or area claim by `owner` over the box from `min` to `max`, its sign at `min`. */
export function claimOf(owner: string, min: Position, max: Position, kind: SignClaimFact["kind"] = "area"): SignClaimFact {
  return { owner, kind, pending: false, dimension: DIM, min, max, sign: min, lines: [] };
}
