// The shell estimate (D1): a pure read of what the hide's construction would do at this spot, so the hostile reflex
// never starts a hide whose shell cannot close. It mirrors `constructShelterPass` (`shelter-construction.ts`) on game
// data only: the carried cap blocks, the cells under the feet, the harvest tool, the loot table, the policy's terrain.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { selectHarvestTool, toolSelection } from "../../navigation/mineflayer/harvest-tool.js";
import { expectedDropOfBreak } from "../../navigation/processes/mining/expected-drop.js";
import { likeliestOrdinaryDrop } from "../../world/block-drops.js";
import { fullProtectionBlock } from "../positioning/combat/build-protection.js";
import { capBlockNames, countCapBlocks, isCapCube } from "../positioning/combat/hide-blocks.js";
import { enclosedInPlace, othersShaftNextStep, shelterFeet, shelterShell, SIDES, solid } from "./shelter-cells.js";
import { HIDE_DEPTH, WALL_IN_BLOCKS } from "./shelter-construction.js";
import { type MinecraftBlock, pitSideRefusal, type ShaftCells, shaftCells, shaftFill } from "./shelter-shaft.js";

export interface ShelterEstimate {
  readonly path: "enclosed" | "ring" | "shaft";
  readonly capBlocks: number;
  readonly shaftCells: number;
  readonly closes: boolean;
  readonly digTicks: number | null;
  readonly why: string | null;
}

type ShelterTerrain = { dig: boolean; place: boolean };

/** The ring: closes when the carried blocks fill every open cell of the shell, and the placement is allowed. */
function ringEstimate(bot: Bot, feet: Vec3, terrain: ShelterTerrain, capBlocks: number): ShelterEstimate {
  // `shelterShell` lists the cap twice (passage and home), so on open ground the count is 10 entries over 9 cells: the
  // ring's real cost there is 8 walls, the eave and the cap, which equals WALL_IN_BLOCKS.
  const open = shelterShell(feet).filter((cell) => !fullProtectionBlock(bot.blockAt(cell))).length;
  const closes = terrain.place && capBlocks >= open;
  let why: string | null = null;
  if (!closes) why = terrain.place ? `too few blocks to wall in here (${capBlocks} of ${open})` : "placing blocks is not permitted";
  return { path: "ring", capBlocks, shaftCells: 0, closes, digTicks: null, why };
}

/**
 * Whether breaking `cell` with the tool the hide would pick leaves an item the cap is built from (O2): `counts` says which
 * items count (the default list's full cubes, or the caller's own names).
 */
function dropCapsHide(bot: Bot, cell: MinecraftBlock, counts: (item: string) => boolean): boolean {
  const item = likeliestOrdinaryDrop(cell.name, bot.version);
  return item !== null && counts(item) && expectedDropOfBreak(bot, cell) === "drops";
}

/** A cap at `cap` rests on a solid side or a solid top (the shaft's own cells are air, and never beside a cap cell). */
function capRests(bot: Bot, cap: Vec3): boolean {
  return SIDES.some((side) => solid(bot.blockAt(cap.plus(side)))) || solid(bot.blockAt(cap.offset(0, 1, 0)));
}

/** The reason the shaft does not close, in the words the model reads; null when it closes. */
function shaftWhy(cells: readonly MinecraftBlock[], terrain: ShelterTerrain, capRest: boolean, capOpen: boolean): string | null {
  if (!terrain.place) return "placing blocks is not permitted";
  if (cells.length < 2 || !capRest) return "the ground under the bot cannot be dug deep enough";
  if (capOpen) return null;
  const first = cells[0]!;
  return first.canHarvest(null)
    ? "no block to cap a shelter"
    : `no block to cap a shelter, and ${first.name} drops nothing without a pickaxe`;
}

/**
 * The shaft: closes when the cap is tried (two cells or more, `capAttempted`), rests on a solid face, and the pit's open
 * sides (`shaftFill`) are covered by the carried blocks: a block carried for the cap and each side, or, with no side open,
 * a dug cell that drops one. `digTicks` is evidence only (O1): each cell's dig, one tool pick and ticks per cell.
 */
function shaftEstimate(bot: Bot, feet: Vec3, terrain: ShelterTerrain, capBlocks: number, counts: (item: string) => boolean, shaft: ShaftCells): ShelterEstimate {
  const { cells, foreign } = shaft;
  const digTicks = cells.reduce(
    (total, cell) => total + Math.ceil(toolSelection(bot, cell, selectHarvestTool(bot, cell)).expectedTicks),
    0,
  );
  // Another owner's cell stops the shaft and fails the hide: no cap is tried, so nothing here closes.
  if (foreign !== null) {
    const why = `${foreign}. ${othersShaftNextStep(terrain, WALL_IN_BLOCKS)}`;
    return { path: "shaft", capBlocks, shaftCells: cells.length, closes: false, digTicks, why };
  }
  const cap = feet.offset(0, 2 - cells.length, 0);
  const capRest = cells.length >= 2 && capRests(bot, cap);
  const fill = shaftFill(bot, feet.offset(0, -cells.length, 0));
  if (fill.length > 0) return pitEstimate(bot, terrain, capBlocks, cells, digTicks, capRest, fill);
  const capOpen = capBlocks > 0 || cells.some((cell) => dropCapsHide(bot, cell, counts));
  const closes = terrain.place && capRest && capOpen;
  return { path: "shaft", capBlocks, shaftCells: cells.length, closes, digTicks, why: closes ? null : shaftWhy(cells, terrain, capRest, capOpen) };
}

/**
 * The shaft with open pit sides (`shaftFill`): the lid's support and the placement must hold, no cell to fill may be
 * another owner's (`pitSideRefusal`), and the carried blocks must cover every cell to fill plus the lid. A dug drop does
 * not count here: the sides take the carried blocks only.
 */
function pitEstimate(
  bot: Bot,
  terrain: ShelterTerrain,
  capBlocks: number,
  cells: readonly MinecraftBlock[],
  digTicks: number,
  capRest: boolean,
  fill: readonly Vec3[],
): ShelterEstimate {
  const base = { path: "shaft" as const, capBlocks, shaftCells: cells.length, digTicks };
  if (!terrain.place || !capRest) return { ...base, closes: false, why: shaftWhy(cells, terrain, capRest, false) };
  const refusal = fill.map((cell) => pitSideRefusal(bot, cell)).find((reason) => reason !== null);
  if (refusal) return { ...base, closes: false, why: `${refusal}. ${othersShaftNextStep(terrain, WALL_IN_BLOCKS)}` };
  const need = fill.length + 1;
  if (capBlocks < need) return { ...base, closes: false, why: `too few blocks to close the sides of the pit here (${capBlocks} of ${need})` };
  return { ...base, closes: true, why: null };
}

/**
 * The shell the hide would close here, read with no change to the world or the inventory. The path mirrors the
 * construction's order: enclosed, then the shaft (`digShelterShaft` digs only with few blocks and terrain.dig), else the
 * ring. `blockNames` is the hide's own block list; the default is `capBlockNames(bot)`: the carried full cubes, and a dug
 * cell's drop counts when it is one (`isCapCube`).
 */
export function estimateShelter(bot: Bot, terrain: ShelterTerrain, blockNames?: readonly string[]): ShelterEstimate {
  const capNames = blockNames ?? capBlockNames(bot);
  const counts = (item: string) => (blockNames === undefined ? isCapCube(bot, item) : blockNames.includes(item));
  const capBlocks = countCapBlocks(bot, capNames);
  const feet = shelterFeet(bot);
  if (enclosedInPlace(bot, blockNames)) return { path: "enclosed", capBlocks, shaftCells: 0, closes: true, digTicks: null, why: null };
  const shaft: ShaftCells = terrain.dig && capBlocks < WALL_IN_BLOCKS ? shaftCells(bot, feet, HIDE_DEPTH) : { cells: [], foreign: null };
  if (shaft.cells.length === 0 && shaft.foreign === null) return ringEstimate(bot, feet, terrain, capBlocks);
  return shaftEstimate(bot, feet, terrain, capBlocks, counts, shaft);
}
