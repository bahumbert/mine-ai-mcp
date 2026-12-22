// Lighting a home (plan 2026-12-11-l6-light-at-home, spec D2-D3): the zones of a home, their free spots, the lights already
// there, and the grid of torches that still has to be placed. Pure: reads come in as `BlockArea`, nothing is sent to the game.
import { planHouse, styleOrDefault } from "../building/plan.ts";
import type { HomeRecord } from "../mind.ts";
import { areaKey, type BlockArea, type Position, type ProtectedArea } from "../runtime-client.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { sameOwner } from "../../../src/world/protected-regions.ts";
import { LEVELING_LABEL } from "./protected-areas.ts";
import { FARM_SIZES } from "../farming/plot.ts";

/** The two zones a bot can light: the room inside its home, and the home's area around it. */
export type LightZone = "interior" | "area";

/**
 * An axis-aligned box of cells, both corners inside it. An area box of a plot carries its `height` (the plot's centre row:
 * the grid points in it stand there, review s10 S2) and, for a farm, its `field` (the 9 x 9 ground the farm grows in, which
 * takes no torch, review s11 S2). A box with no height is a room or an old box: its points stand at the door's row.
 */
export interface LightBox {
  readonly min: Position;
  readonly max: Position;
  readonly height?: number;
  readonly field?: LightBox;
}

/** The ring around the home box on x and z of a home with no plot: the doorstep and the way in (estimate, spec D2). */
export const NO_PLOT_HOME_RING = 8;
/** An own box with no plot is read as part of the area when it lies within this many blocks (each axis) of a land plot. */
export const OLD_BOX_LIGHT_REACH = 8;
/**
 * The most `view_blocks` reads the area takes. The former 48 x 48 clip (13 rows) took 72 (6 x 6 x 2);
 * a home plot (21 x 21) takes 18, a farm plot (13 x 13) and a pen plot (15 x 15) 8 each, the cut rows and the row below
 * counted: the home plot and six farms fit (66).
 */
export const AREA_READ_BUDGET = 72;
/** The most rows of the area above and below a plot's centre (or the door, for an old box): every box is cut to them (estimate, spec D2). */
export const HOME_AREA_HEIGHT = 6;
/** The rows below each area box that its read takes: the block under the lowest cell is read too (`light-zone.ts` `readBoxes`). */
export const AREA_ROWS_BELOW = 1;
/** How far (blocks, horizontal) from the door the bot reads or lights its home. */
export const HOME_LIGHT_RANGE = 48;

/** The game tags of a cell a block can be placed in; the game's own judgement of what a placed block replaces (as `claim-sign.ts`). */
const FREE_CELL_TAGS: readonly string[] = ["air", "replaceable"];
/** The game tag of leaves: a leaf top is no ground (a torch there burns away with the tree). */
const LEAVES_TAG = "leaves";

/**
 * The spacing, in blocks on x and z, of the torches of both zones, from the light of the block placed. A point's square
 * reaches half a spacing on each of two axes, so `spacing` blocks Manhattan; the other half of the light covers the
 * snap of the spot (up to half a spacing) and slopes (estimate; overworld monsters spawn only at block light 0:
 * minecraft-data 1.21.3 `loginPacket.json` `monster_spawn_block_light_limit` 0, **unverified** for our 1.21.4 server).
 * One spacing for both zones and no persona key or step field for it: the owner will parameterise it later (O2,
 * 2026-12-11: "put the same spacing for now and that's it, we will parameter this later"). Below 1 the block is too dim.
 */
export function lightSpacing(emitLight: number): number {
  return Math.floor((emitLight - 1) / 2);
}

/** The cells of a home's plan, re-planned from its record as `set-home.ts` does for its box. */
function homePlanCells({ house }: HomeRecord) {
  return planHouse(styleOrDefault(house.style), house.size, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles).cells;
}

/** The cells one above each floor cell of the home's plan: the room's standing cells, doorstep and walls not among them. */
export function roomCells(home: HomeRecord): Position[] {
  return homePlanCells(home).filter((cell) => cell.role === "floor").map(({ x, y, z }) => ({ x, y: y + 1, z }));
}

/**
 * The box a read of the room covers: the floor row (the support under the cells) up to the top of the room's air, over
 * the floor's columns.
 */
export function roomBox(home: HomeRecord): LightBox {
  const cells = homePlanCells(home);
  const floor = cells.filter((cell) => cell.role === "floor");
  const columns = new Set(floor.map((cell) => `${cell.x},${cell.z}`));
  const top = Math.max(...cells.filter((cell) => cell.role === "air" && columns.has(`${cell.x},${cell.z}`)).map((cell) => cell.y));
  return {
    min: { x: Math.min(...floor.map((cell) => cell.x)), y: Math.min(...floor.map((cell) => cell.y)), z: Math.min(...floor.map((cell) => cell.z)) },
    max: { x: Math.max(...floor.map((cell) => cell.x)), y: top, z: Math.max(...floor.map((cell) => cell.z)) },
  };
}

/** The box cut to `limit`; null when nothing of it is left. */
function cutTo(box: LightBox, limit: LightBox): LightBox | null {
  const min = { x: Math.max(box.min.x, limit.min.x), y: Math.max(box.min.y, limit.min.y), z: Math.max(box.min.z, limit.min.z) };
  const max = { x: Math.min(box.max.x, limit.max.x), y: Math.min(box.max.y, limit.max.y), z: Math.min(box.max.z, limit.max.z) };
  return min.x > max.x || min.y > max.y || min.z > max.z ? null : { min, max };
}

/** The gap in blocks between two boxes on one axis: 0 where they overlap, else the difference of the nearest faces. */
function gapOf(a: { readonly min: number; readonly max: number }, b: { readonly min: number; readonly max: number }): number {
  return Math.max(0, a.min - b.max, b.min - a.max);
}

/** The `view_blocks` reads a box takes: 9 wide on x and z, 7 high per read (`runtime-client.ts`), the row below the box included. */
function readsOf(box: LightBox): number {
  return Math.ceil((box.max.x - box.min.x + 1) / 9) * Math.ceil((box.max.z - box.min.z + 1) / 9) * Math.ceil((box.max.y - box.min.y + 1 + AREA_ROWS_BELOW) / 7);
}

/** The box cut to the rows `HOME_AREA_HEIGHT` above and below `centreY` (its columns kept); null when no row is left. */
function rowsAround(box: LightBox, centreY: number): LightBox | null {
  return cutTo(box, {
    min: { x: box.min.x, y: centreY - HOME_AREA_HEIGHT, z: box.min.z },
    max: { x: box.max.x, y: centreY + HOME_AREA_HEIGHT, z: box.max.z },
  });
}

const boxOf = (area: ProtectedArea): LightBox => ({ min: area.min, max: area.max });

/** Whether a plot row is the home plot of `home`: a home plot whose columns hold the door. */
function isHomePlotOf(home: HomeRecord, area: ProtectedArea): boolean {
  const { door } = home;
  return area.plot?.kind === "home" && area.min.x <= door.x && door.x <= area.max.x && area.min.z <= door.z && door.z <= area.max.z;
}

/** A row's dimension as the store keeps it: an absent one is the home's own. */
function inDimension(area: ProtectedArea, dimension: string): boolean {
  return sameDimension(area.dimension ?? dimension, dimension);
}

/**
 * The 9 x 9 field of a farm plot (its largest size in `FARM_SIZES`, centred on the plot) over the rows of `cut`; no field for
 * the other plot kinds. Its ground is grown in, so no torch stands in it (review s11 S2).
 */
function fieldOf(area: ProtectedArea, cut: LightBox): LightBox | undefined {
  if (area.plot?.kind !== "farm") return undefined;
  const half = (Math.max(...FARM_SIZES) - 1) / 2;
  const { x, z } = area.plot.centre;
  return { min: { x: x - half, y: cut.min.y, z: z - half }, max: { x: x + half, y: cut.max.y, z: z + half } };
}

/**
 * The boxes of the home's area with their grid heights (see {@link LightBox}), read in this order until the reads (see
 * {@link readsOf}) would pass {@link AREA_READ_BUDGET}: the home plot, then the other plots of its land nearest `standing`
 * first (a plot is cut to {@link HOME_AREA_HEIGHT} rows above and below its centre, its points stand at the centre row),
 * then the bot's own boxes with no plot that lie within {@link OLD_BOX_LIGHT_REACH} blocks of a land plot (cut to the rows
 * about the door, its points at the door's row). A leveling margin and another owner's rows are never read. A home with no
 * plot has only its ring, {@link NO_PLOT_HOME_RING} blocks around its box on x and z, at the door's row.
 */
export function areaGrid(home: HomeRecord, areas: readonly ProtectedArea[], self: string, standing: Position): LightBox[] {
  const own = areas.filter((area) => sameOwner(area.owner, self) && inDimension(area, home.dimension));
  const plots = own.filter((area) => area.plot !== undefined);
  const homePlot = plots.find((area) => isHomePlotOf(home, area));
  if (homePlot === undefined) {
    return [{
      min: { x: home.min.x - NO_PLOT_HOME_RING, y: home.min.y, z: home.min.z - NO_PLOT_HOME_RING },
      max: { x: home.max.x + NO_PLOT_HOME_RING, y: home.max.y, z: home.max.z + NO_PLOT_HOME_RING },
      height: home.door.y,
    }];
  }
  const landOf = (area: ProtectedArea) => area.landId ?? area.regionId;
  const land = plots.filter((area) => landOf(area) === landOf(homePlot));
  const others = land.filter((area) => area !== homePlot).sort((left, right) => {
    const distance = (area: ProtectedArea) => Math.hypot(area.plot!.centre.x - standing.x, area.plot!.centre.z - standing.z);
    return distance(left) - distance(right) || left.regionId - right.regionId;
  });
  const boxes: LightBox[] = [];
  let reads = 0;
  const take = (cut: LightBox | null, height: number, area?: ProtectedArea): boolean => {
    if (cut === null) return true;
    if (reads + readsOf(cut) > AREA_READ_BUDGET) return false;
    reads += readsOf(cut);
    const field = area === undefined ? undefined : fieldOf(area, cut);
    boxes.push({ min: cut.min, max: cut.max, height, ...(field === undefined ? {} : { field }) });
    return true;
  };
  for (const area of [homePlot, ...others]) {
    if (!take(rowsAround(boxOf(area), area.plot!.centre.y), area.plot!.centre.y, area)) break;
  }
  const oldBoxes = own.filter((area) => area.plot === undefined && !area.label.startsWith(LEVELING_LABEL)
    && land.some((plot) => gapOf({ min: area.min.x, max: area.max.x }, { min: plot.min.x, max: plot.max.x }) <= OLD_BOX_LIGHT_REACH
      && gapOf({ min: area.min.z, max: area.max.z }, { min: plot.min.z, max: plot.max.z }) <= OLD_BOX_LIGHT_REACH));
  // An old box too big for the budget is skipped, not the end of the list: the smaller old boxes after it still count.
  // A box already inside a box read (a house built in its plot) is no old box of its own: it would be read twice.
  for (const area of oldBoxes) {
    const cut = rowsAround(boxOf(area), home.door.y);
    if (cut !== null && boxes.some((taken) => contains(taken, cut.min) && contains(taken, cut.max))) continue;
    take(cut, home.door.y);
  }
  return boxes;
}

/** Every cell of the boxes, once each (the boxes may overlap). */
export function boxCells(boxes: readonly LightBox[]): Position[] {
  const cells = new Map<string, Position>();
  for (const box of boxes) for (const cell of cellsOfBox(box)) cells.set(areaKey(cell.x, cell.y, cell.z), cell);
  return [...cells.values()];
}

function* cellsOfBox({ min, max }: LightBox): Generator<Position> {
  for (let x = min.x; x <= max.x; x += 1) {
    for (let y = min.y; y <= max.y; y += 1) for (let z = min.z; z <= max.z; z += 1) yield { x, y, z };
  }
}

function contains(box: LightBox, { x, y, z }: Position): boolean {
  return inColumn(box, x, z) && y >= box.min.y && y <= box.max.y;
}

/** Whether the column (x, z) crosses the box, at any height. */
function inColumn({ min, max }: LightBox, x: number, z: number): boolean {
  return x >= min.x && x <= max.x && z >= min.z && z <= max.z;
}

/** The home box, whose columns the area never lights (walls and roof are not ground); `planLight`'s `excluded` for the area. */
export function footprintOf(home: HomeRecord): LightBox {
  return { min: home.min, max: home.max };
}

/** The kind of the block read at a cell; undefined when the cell was not read. */
function kindAt(read: BlockArea, { x, y, z }: Position) {
  const name = read.blocks.get(areaKey(x, y, z));
  return name === undefined ? undefined : read.kinds[name];
}

/**
 * Whether a torch can stand in `cell`: it is read and known, free (the game's tags `air` or `replaceable`) and not a
 * fluid (seagrass is replaceable and holds water), the cell above is not solid, and the block below is a full cube (a
 * fluid is never one: the runtime's kinds give no block both) that is no leaves. A cell above the read is not judged but
 * one below it is a no spot: a reader gives every box one row below its lowest cell.
 */
function isSpot(read: BlockArea, cell: Position): boolean {
  const here = kindAt(read, cell);
  if (here === undefined || here.known === false || here.fluid === true || !FREE_CELL_TAGS.some((tag) => here.tags?.includes(tag) === true)) return false;
  if (kindAt(read, { ...cell, y: cell.y + 1 })?.solid === true) return false;
  const below = kindAt(read, { ...cell, y: cell.y - 1 });
  return below !== undefined && below.known !== false && below.fullCube === true && below.tags?.includes(LEAVES_TAG) !== true;
}

/**
 * The cells of `cells` where a torch can stand in `zone`: {@link isSpot}, never inside a box of another player
 * (`foreign`), never in a farm's `fields` (the ground it grows in, review s11 S2), and for the area never in a column of
 * the home box's footprint (its walls and roof are not ground).
 */
export function zoneSpots(read: BlockArea, cells: readonly Position[], home: HomeRecord, zone: LightZone, foreign: readonly ProtectedArea[], fields: readonly LightBox[] = []): Position[] {
  return cells.filter((cell) => isSpot(read, cell)
    && !foreign.some((area) => contains(area, cell))
    && !fields.some((field) => contains(field, cell))
    && (zone === "interior" || !inColumn(footprintOf(home), cell.x, cell.z)));
}

/** A cell giving light, and how much (game data: the block kind's `emitLight`). */
export interface PlacedLight {
  readonly at: Position;
  readonly emitLight: number;
}

/**
 * The lights of the read that count for a zone: for the room only those inside its walls, for the area every one but
 * those inside the home's box (a wall stops light).
 */
export function zoneLights(read: BlockArea, home: HomeRecord, zone: LightZone): PlacedLight[] {
  const room = roomBox(home);
  const lights: PlacedLight[] = [];
  for (const [key, name] of read.blocks) {
    const emitLight = read.kinds[name]?.emitLight ?? 0;
    if (emitLight <= 0) continue;
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    const at = { x, y, z };
    if (zone === "interior" ? contains(room, at) : !contains(home, at)) lights.push({ at, emitLight });
  }
  return lights;
}

/**
 * What a zone still needs: `uncovered` are the spots chosen for the grid points no light reaches (each counts as a light
 * of the block's own for the points after it), `noSpot` the uncovered points with no place to stand a torch, `points`
 * all the grid points of the zone.
 */
export interface LightPlan {
  readonly uncovered: readonly Position[];
  readonly noSpot: number;
  readonly points: number;
}

const manhattan = (a: Position, b: Position) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);

/** The candidate nearest the point on x and z; ties to the one nearest `height`, then the lowest x, z, y. */
function nearest(candidates: readonly Position[], point: Position, height: number): Position | undefined {
  const across = (spot: Position) => (spot.x - point.x) ** 2 + (spot.z - point.z) ** 2;
  return [...candidates].sort((a, b) => across(a) - across(b) || Math.abs(a.y - height) - Math.abs(b.y - height) || a.x - b.x || a.z - b.z || a.y - b.y)[0];
}

/** The spot nearest the point within `radius` on x and z, among those `covers` accepts (see {@link nearest}). */
function nearestSpot(byColumn: ReadonlyMap<string, readonly Position[]>, point: Position, radius: number, height: number, covers: (spot: Position) => boolean): Position | undefined {
  const near: Position[] = [];
  for (let dx = -radius; dx <= radius; dx += 1) for (let dz = -radius; dz <= radius; dz += 1) near.push(...byColumn.get(`${point.x + dx},${point.z + dz}`) ?? []);
  return nearest(near.filter(covers), point, height);
}

/** The columns of a box's grid: every `spacing` blocks on x and z from its min corner, inside the box. */
function gridColumns(box: LightBox, spacing: number): { x: number; z: number }[] {
  const columns: { x: number; z: number }[] = [];
  for (let x = box.min.x; x <= box.max.x; x += spacing) for (let z = box.min.z; z <= box.max.z; z += spacing) columns.push({ x, z });
  return columns;
}

/**
 * Grid points every `spacing` blocks on x and z from each box's min corner (see {@link gridColumns}); a point stands at its
 * box's `height`, or at `doorY` for a box with none. In order (x, then z) a point is covered when a light
 * `L` (one read, or one this plan chose) leaves its light at the point's square: `manhattan(L, point) + spacing <=
 * L.emitLight - 1`. An uncovered point takes the spot nearest it within half a spacing ({@link nearestSpot}); a point in
 * a farm's field takes the spot nearest it in the plot's outer rows, however far (the field has none, review s11 S2).
 * A spot is taken only if a torch there covers the point (review s10 blocking: on uneven ground a spot 3 rows off never
 * covers, and the next call would add one more torch each time); none counts as `noSpot`. No light computation.
 * `zone` is where the grids stand, not the spots: a furnished corner still anchors its box's grid. A point in a column of
 * `excluded` (the home's footprint for the area, which {@link zoneSpots} gives no spot) is no point of the zone.
 */
export function planLight(spots: readonly Position[], lights: readonly PlacedLight[], spacing: number, emitLight: number, doorY: number, zone: readonly LightBox[], excluded: readonly LightBox[] = []): LightPlan {
  if (!(spacing >= 1)) throw new Error(`[LIGHT_SPACING] a light grid needs a spacing of at least 1 block, got ${spacing}`);
  const byColumn = new Map<string, Position[]>();
  for (const spot of spots) byColumn.set(`${spot.x},${spot.z}`, [...byColumn.get(`${spot.x},${spot.z}`) ?? [], spot]);
  const radius = Math.floor(spacing / 2);
  const shining: PlacedLight[] = [...lights];
  const uncovered: Position[] = [];
  let noSpot = 0;
  // Each box's grid starts at its own min corner (a farm beside the home keeps its own corner columns on the grid); a
  // column two boxes share is the grid point of the first box that holds it.
  const grid = zone.flatMap((box) => gridColumns(box, spacing).map((column) => ({ ...column, box })))
    .filter(({ x, z, box }) => zone.find((held) => inColumn(held, x, z)) === box && !excluded.some((cut) => inColumn(cut, x, z)))
    .sort((a, b) => a.x - b.x || a.z - b.z);
  for (const { x, z, box: holder } of grid) {
    const height = holder.height ?? doorY;
    const point = { x, y: height, z };
    if (shining.some((light) => manhattan(light.at, point) + spacing <= light.emitLight - 1)) continue;
    const covers = (cell: Position) => manhattan(cell, point) + spacing <= emitLight - 1;
    const inField = holder.field !== undefined && inColumn(holder.field, x, z);
    const spot = inField ? nearest(spots.filter((cell) => inColumn(holder, cell.x, cell.z) && covers(cell)), point, height) : nearestSpot(byColumn, point, radius, height, covers);
    if (spot === undefined) noSpot += 1;
    else { uncovered.push(spot); shining.push({ at: spot, emitLight }); }
  }
  return { uncovered, noSpot, points: grid.length };
}
