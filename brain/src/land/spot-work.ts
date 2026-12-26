// What one farm, pen or house spot costs to flatten: an estimate from the ground's columns (no block read), and the count,
// which is the levelling the build itself runs (`planLevelFor` + `levelWork`). `survey.ts` decides which spots are measured.
import { soilRowOf, type SoilRowBlock } from "../../../src/world/farm-soil-row.ts";
import type { PlotKind } from "../../../src/world/plots.ts";
import { EMPTY, LIQUIDS, levelWork, type LevelPlan, type Zone } from "../building/terrain.ts";
import { LAVA, type TillFacts } from "../farming/site.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { areaKey, columnKey, type BlockArea, type SurfaceArea, type SurfaceColumn } from "../runtime-types.ts";
import { planLevelFor } from "../skills/level-zone.ts";
import { buildLevel, farmSoilTest } from "./build-level.ts";

/** Every plot kind is surveyed: a `home` spot is the door of a house (spec 2026-12-24-small-homes D4 "Where"). */
export type SurveyKind = PlotKind;

/** The 64 x 64 tiles a judge reads at most (a 192 x 192 area), the ones nearest the bot. */
export const SURVEY_TILES = 9;
/** The side of a tile of `surfaceIn` (the runtime's limit per call). */
const TILE = 64;
/** The side of the farm or pen a spot is judged for (`buildLevel`'s size): the largest a plot holds. */
const SPOT_SIZE = 9;

/** The columns a spot's build would level. */
function zoneOf(kind: SurveyKind, spot: Position): Zone {
  return buildLevel(kind, spot, SPOT_SIZE).zone;
}

/** The zone's columns as read, or null when one of them is not read or not loaded. */
function columnsOf(zone: Zone, columns: SurfaceArea): { readonly x: number; readonly z: number; readonly column: SurfaceColumn }[] | null {
  const found: { x: number; z: number; column: SurfaceColumn }[] = [];
  for (let x = zone.minX; x <= zone.maxX; x += 1) for (let z = zone.minZ; z <= zone.maxZ; z += 1) {
    const column = columns.get(columnKey(x, z));
    if (column === undefined || column === null) return null;
    found.push({ x, z, column });
  }
  return found;
}

/**
 * The work of one column with the feet row at `level`: what stands at or above it dug (a tree up to its top), one row
 * under it filled (`below` rows at most), liquid at or above it filled and then dug.
 */
function columnWork(column: SurfaceColumn, level: number, below: number, spot: { readonly placedWater: boolean; readonly mayStayLower: boolean }): number {
  // `groundY` is the feet level above the highest solid block.
  const solidTop = column.groundY - 1;
  const dug = Math.max(0, (column.tree ? column.topY : solidTop) - level + 1);
  // The farm's middle is its water, placed later.
  if (spot.placedWater) return dug;
  // Amendment a2 (D2): a dry column may keep its ground one row under the water's row.
  const keepsLower = spot.mayStayLower && !column.wet && !column.lava && solidTop === level - 2;
  const filled = keepsLower ? 0 : Math.min(below, Math.max(0, level - 1 - solidTop));
  const liquid = Math.max(0, column.surfaceY - Math.max(level, column.groundY));
  return dug + filled + 2 * liquid;
}

/** The work of a `kind` at `centre` with the feet row at `level`; null when a column of its zone is not read. */
export function levelWorkAt(kind: SurveyKind, centre: Position, columns: SurfaceArea, level: number): number | null {
  const built = buildLevel(kind, centre, SPOT_SIZE);
  const zone = columnsOf(built.zone, columns);
  if (zone === null) return null;
  const below = built.options.below ?? 1;
  return zone.reduce((sum, { x, z, column }) => {
    const fromWater = Math.abs(x - centre.x) + Math.abs(z - centre.z);
    // The water's four side cells stay at its row (a2 D2).
    const spot = { placedWater: kind === "farm" && fromWater === 0, mayStayLower: kind === "farm" && fromWater > 1 };
    return sum + columnWork(column, level, below, spot);
  }, 0);
}

/** Whether every column of the spot's zone is read: an unloaded column is not unfit ground, it is unknown. */
export function zoneRead(kind: SurveyKind, centre: Position, columns: SurfaceArea): boolean {
  return columnsOf(zoneOf(kind, centre), columns) !== null;
}

/**
 * The estimate of a spot: the feet row is one over the lower median of the dry columns' solid tops; a farm also tries one
 * row higher (its water on the next row, a2 D4) and keeps the less work, the lower row on a tie. Null when a column is not
 * read or none is dry; for a house also when a column holds water or lava (a house goes on dry ground).
 */
export function estimateSpot(kind: SurveyKind, centre: Position, columns: SurfaceArea): { readonly level: number; readonly work: number } | null {
  const zone = columnsOf(zoneOf(kind, centre), columns);
  if (zone === null || (kind === "home" && zone.some(({ column }) => column.wet || column.lava))) return null;
  const tops = zone.filter(({ column }) => !column.wet && !column.lava).map(({ column }) => column.groundY - 1).sort((left, right) => left - right);
  const median = tops[Math.floor((tops.length - 1) / 2)];
  if (median === undefined) return null;
  const levels = kind === "farm" ? [median + 1, median + 2] : [median + 1];
  const [best] = levels.map((level) => ({ level, work: levelWorkAt(kind, centre, columns, level)! })).sort((left, right) => left.work - right.work);
  return best ?? null;
}

/** The centre a spot is built at for a feet row: a farm's water is one row under it, a pen's fence row is the row itself. */
export function centreAt(kind: SurveyKind, spot: Position, level: number): Position {
  return { x: spot.x, y: kind === "farm" ? level - 1 : level, z: spot.z };
}

/**
 * The ground of the spots' zones: of the 64 x 64 tiles (from the zones' north-west corner) a zone touches, the
 * {@link SURVEY_TILES} nearest `standing`. A column outside them is not in the answer.
 */
export async function readGround(runtime: BotRuntime, kind: SurveyKind, spots: readonly Position[], standing: Position): Promise<SurfaceArea> {
  const zones = spots.map((spot) => zoneOf(kind, spot));
  const west = Math.min(...zones.map((zone) => zone.minX));
  const north = Math.min(...zones.map((zone) => zone.minZ));
  const touched = new Map<string, { readonly x: number; readonly z: number }>();
  for (const zone of zones) {
    for (let i = Math.floor((zone.minX - west) / TILE); i <= Math.floor((zone.maxX - west) / TILE); i += 1) {
      for (let k = Math.floor((zone.minZ - north) / TILE); k <= Math.floor((zone.maxZ - north) / TILE); k += 1) touched.set(columnKey(i, k), { x: west + i * TILE, z: north + k * TILE });
    }
  }
  const distance = (tile: { readonly x: number; readonly z: number }) => Math.hypot(tile.x + TILE / 2 - standing.x, tile.z + TILE / 2 - standing.z);
  const columns = new Map<string, SurfaceColumn | null>();
  for (const tile of [...touched.values()].sort((left, right) => distance(left) - distance(right)).slice(0, SURVEY_TILES)) {
    const read = await runtime.surfaceIn(tile, { x: tile.x + TILE - 1, z: tile.z + TILE - 1 });
    for (const [key, column] of read) columns.set(key, column);
  }
  return columns;
}

/**
 * The count of a spot: the levelling of the build at `centre`, read the way the build reads it. Null when it floats after
 * the deeper re-read, a cell is not loaded, the levelling fills lava first (B2 T4: no spot is offered over lava), or (a
 * farm) the plan leaves a soil row the farm's soil test refuses (with what `facts` says a hoe failed on).
 */
export async function countSpot(runtime: BotRuntime, kind: SurveyKind, centre: Position, facts: TillFacts | undefined): Promise<number | null> {
  const built = buildLevel(kind, centre, SPOT_SIZE, farmSoilTest(facts));
  const { plan, area, floating } = await planLevelFor(runtime, built.zone, built.level, built.options);
  if (floating || fillsLava(plan, area)) return null;
  const work = levelWork(plan, area);
  if (work === null || (kind === "farm" && !soilHolds(built, centre, plan, area))) return null;
  return work;
}

/** Whether the levelling fills a cell with lava first: its liquid is read as work by `levelWork`, so the count says nothing of it. */
function fillsLava(plan: LevelPlan, area: BlockArea): boolean {
  return plan.phases.fillFirst.flat().some((cell) => area.blocks.get(areaKey(cell.x, cell.y, cell.z)) === LAVA);
}

/**
 * The farm's soil test after the plan (a2 D3): every column but the water's holds, on its soil row (`soilRowOf`, the cells
 * as the plan leaves them), a block the soil test takes; a filled cell counts as the soil it is filled with.
 */
function soilHolds(built: ReturnType<typeof buildLevel>, centre: Position, plan: LevelPlan, area: BlockArea): boolean {
  const { oneLower, fillWith } = built.options;
  if (oneLower === undefined) return true;
  const changed = new Map(plan.batches.flat().map((cell) => [areaKey(cell.x, cell.y, cell.z), cell.block]));
  const isSoil = (name: string) => name === fillWith || oneLower.isSoil(name, area.kinds[name]?.tags ?? []);
  const water = { x: centre.x, y: built.level - 1, z: centre.z };
  const blockAt = (x: number, y: number, z: number): SoilRowBlock | null => {
    const key = areaKey(x, y, z);
    const name = changed.get(key) ?? area.blocks.get(key);
    if (name === undefined) return null;
    const kind = area.kinds[name];
    return { name, open: EMPTY.has(name) || kind?.solid === false, liquid: LIQUIDS.has(name) || kind?.fluid === true };
  };
  for (let x = built.zone.minX; x <= built.zone.maxX; x += 1) for (let z = built.zone.minZ; z <= built.zone.maxZ; z += 1) {
    if (x === centre.x && z === centre.z) continue;
    const row = soilRowOf({ x, z }, water, (y) => blockAt(x, y, z), isSoil);
    const block = row === null ? null : blockAt(x, row, z);
    if (block === null || !isSoil(block.name)) return false;
  }
  return true;
}
