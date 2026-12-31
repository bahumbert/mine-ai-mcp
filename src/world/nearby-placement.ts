import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isPassable, observeMineflayerBlock } from "../navigation/index.js";
import { cellIntersectsPlayerBody, cellKey } from "../utils/index.js";
import { isAir, isDryPlacementSite, isLiquid, supportsFlatPlacement } from "./block-classification.js";
import { tagsOf } from "./block-tags.js";
import { coverOver } from "./cover.js";
import { placeBlock, findPlacementSupport, type WorldBlock } from "./placement.js";
import { chestOpeningObstruction, coversChestOrBed } from "./chest-clearance.js";
import { faceSight, type FaceSight } from "./face-sight.js";
import { hasItemFamily } from "./item-families.js";
import { keptRoomSpot, LAST_BED_PAIR, plotReader, type PlotRead, type PlotReader } from "./bed-room.js";
import { anyRegionAt, areaWords, foreignRegionAt, homePlotAt, protectedRegionAt, readProtectedRegions, regionHolds, type ProtectedRegion } from "./protected-regions.js";
import { CRAFTING_STATION } from "./workstations.js";

/** Vanilla block-interaction reach, measured from the bot's feet cell like every other placement here. */
const NEARBY_PLACEMENT_REACH = 4;
/** The cells searched around the bot on x and z, unless a caller says otherwise. */
const NEARBY_SEARCH_RADIUS = 3;
/** Feet level first, then the step down and the step up; a cell two up is over the bot's head. */
const SEARCH_HEIGHTS = [0, -1, 1] as const;

export type NearbyPlacement =
  | { readonly kind: "placed"; readonly position: Vec3; readonly block: WorldBlock }
  | { readonly kind: "no_item" }
  /** `foreignArea`: set when cells were free only inside an area another player owns (every placement refuses it, ADR-012): where it is and the way out. */
  | { readonly kind: "no_cell"; readonly foreignArea?: string }
  | { readonly kind: "failed"; readonly position: Vec3; readonly error: string };

interface PlacementCell {
  readonly position: Vec3;
  readonly support: NonNullable<ReturnType<Bot["blockAt"]>>;
  /** The face of the support the block is placed against: from the support toward the cell. */
  readonly face: Vec3;
}

/** A cell's rank: lower is tried first; null refuses the cell. */
type CellRank = (cell: Vec3) => number | null;

/** How cells are judged: their rank, and for a station or a chest the sight asked of the face a block is set against. */
interface CellRule {
  readonly rank: CellRank;
  readonly sees?: FaceSight;
}

/** Where the bot stands, or would stand: its feet cell and its body position. */
interface Standing {
  readonly feet: Vec3;
  readonly body: Vec3;
}

/**
 * A home plot the bot stands in, read for one synchronous choice of a cell: its door (the plot's centre cell), which of
 * its cells are under a roof, the walk over the door's row and what is in sight there.
 */
export interface HomeGround {
  readonly region: ProtectedRegion;
  readonly door: Vec3;
  readonly underRoof: (cell: Vec3) => boolean;
  /** Whether the cell is walled in at its height: the plot's passable cells reachable from it stay inside its box. */
  readonly enclosed: (cell: Vec3) => boolean;
  readonly doorRow: DoorRow;
  readonly sees: FaceSight;
}

/**
 * The plot's columns on the door's row, numbered along x first: where the walk starts (the door's column and its four
 * sides: a shut door is solid, the cells beside it are still the way in) and which columns it reaches (1).
 */
interface DoorRow {
  readonly width: number;
  readonly starts: readonly number[];
  readonly reached: Uint8Array;
  readonly count: number;
}

function columnOf(region: ProtectedRegion, x: number, z: number): number {
  return x - region.min.x + (z - region.min.z) * (region.max.x - region.min.x + 1);
}

/** The columns side steps from `starts` reach over the open ones, in rows of `width` columns. */
function walkColumns(width: number, size: number, starts: readonly number[], isOpen: (column: number) => boolean): { reached: Uint8Array; count: number } {
  const reached = new Uint8Array(size);
  const next: number[] = [];
  let count = 0;
  const enter = (column: number) => {
    if (reached[column] !== 0 || !isOpen(column)) return;
    reached[column] = 1;
    count += 1;
    next.push(column);
  };
  starts.forEach(enter);
  for (let column = next.pop(); column !== undefined; column = next.pop()) {
    if (column % width > 0) enter(column - 1);
    if (column % width < width - 1) enter(column + 1);
    if (column >= width) enter(column - width);
    if (column + width < size) enter(column + width);
  }
  return { reached, count };
}

/** Each cell's answer is worked out once: for one synchronous choice, in which nothing changes. */
function oncePerCell<T>(answer: (cell: Vec3) => T): (cell: Vec3) => T {
  const known = new Map<string, T>();
  return (cell) => {
    const key = cellKey(cell);
    let value = known.get(key);
    if (value === undefined) known.set(key, (value = answer(cell)));
    return value;
  };
}

type LoadedOrUnloaded = ReturnType<Bot["blockAt"]>;

/**
 * The walls of a home plot around a cell, read at the cell's height: a flood over the passable cells that reach it,
 * a door or a fence gate counted as a wall, and the door's own cells too (H1). It is enclosed when the flood reaches no
 * cell on the plot's edge and no unloaded one. Every cell the flood met shares the answer, since they are one component of passable cells.
 * It is not `walkColumns`: that flood runs over a dense column array with a bool per cell, and has no edge to stop at;
 * this one walks unbounded cells and stops at the first edge or unloaded cell it reaches.
 */
function enclosureOf(bot: Bot, region: ProtectedRegion, door: Vec3, read: (cell: Vec3) => LoadedOrUnloaded): (cell: Vec3) => boolean {
  const known = new Map<string, boolean>();
  const inDoorway = (cell: Vec3) => cell.x === door.x && cell.z === door.z && (cell.y === door.y || cell.y === door.y + 1);
  const passable = (cell: Vec3, block: NonNullable<LoadedOrUnloaded>) =>
    !inDoorway(cell) && isPassable(observeMineflayerBlock(block)) && !tagsOf(block.name, bot.version).some((tag) => tag === "doors" || tag === "fence_gates");
  const onEdge = (cell: Vec3) => cell.x === region.min.x || cell.x === region.max.x || cell.z === region.min.z || cell.z === region.max.z;
  return (start) => {
    const answered = known.get(cellKey(start));
    if (answered !== undefined) return answered;
    const first = read(start);
    if (first === null || !passable(start, first)) return false;
    const met = new Set<string>([cellKey(start)]);
    const stack: Vec3[] = [start];
    let sealed = true;
    search: for (let cell = stack.pop(); cell !== undefined; cell = stack.pop()) {
      if (onEdge(cell)) {
        sealed = false;
        break;
      }
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const next = cell.offset(dx, 0, dz);
        const key = cellKey(next);
        if (met.has(key)) continue;
        const block = read(next);
        if (block === null) {
          sealed = false;
          break search;
        }
        if (!passable(next, block)) continue;
        met.add(key);
        stack.push(next);
      }
    }
    for (const key of met) known.set(key, sealed);
    return sealed;
  };
}

/** The home plot holding the feet cell, its door's row walked; null when the feet are not in the bot's home plot. */
export function homeGround(bot: Bot, feet: Vec3): HomeGround | null {
  const region = homePlotAt(bot, feet);
  if (region?.plot === undefined) return null;
  const door = new Vec3(region.plot.centre.x, region.plot.centre.y, region.plot.centre.z);
  const read = oncePerCell((cell) => bot.blockAt(cell));
  // A solid non-leaf block above the cell, inside the plot's rows (the shared rule of `cover.ts`). An unloaded block
  // above is not read as roof: the cell then ranks as open.
  const underRoof = oncePerCell((cell) =>
    coverOver(
      (x, y, z) => {
        const block = read(new Vec3(x, y, z));
        return block === null ? null : { solid: block.boundingBox === "block", tags: tagsOf(block.name, bot.version) };
      },
      cell,
      region.max.y,
    ));
  const width = region.max.x - region.min.x + 1;
  const size = width * (region.max.z - region.min.z + 1);
  const starts = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => columnOf(region, door.x + dx!, door.z + dz!));
  // Feet and head both air: a player walks through the column.
  const walkable = (column: number) => {
    const cell = new Vec3(region.min.x + (column % width), door.y, region.min.z + Math.floor(column / width));
    return isAir(read(cell)) && isAir(read(cell.offset(0, 1, 0)));
  };
  return {
    region, door, underRoof, enclosed: enclosureOf(bot, region, door, read),
    doorRow: { width, starts, ...walkColumns(width, size, starts, walkable) }, sees: faceSight(bot),
  };
}

/**
 * Whether blocks in `cells` cut a column the door reaches now off from it: a block on the door's row, or at its head
 * height, closes its column. Reads no block: the walk goes again over the columns already reached.
 */
function cutsOffFromDoor(ground: HomeGround, cells: readonly Vec3[]): boolean {
  const { width, starts, reached, count } = ground.doorRow;
  const closed = new Set(cells
    .filter((cell) => cell.y === ground.door.y || cell.y === ground.door.y + 1)
    .map((cell) => columnOf(ground.region, cell.x, cell.z)));
  let taken = 0;
  for (const column of closed) taken += reached[column]!;
  if (taken === 0) return false;
  const after = walkColumns(width, reached.length, starts, (column) => reached[column] === 1 && !closed.has(column));
  return after.count < count - taken;
}

/**
 * The rank of cells (one cell, or the two of a bed) for a bot in its home plot: 0 under a roof and walled in, 1 under a
 * roof but open to the plot (eaves, a gap in a wall), 2 in the open inside the plot, 3 outside every region, 4 outside
 * the plot in the bot's own region; null refuses them. Refused: a cell in the door's 3 x 3 columns, a foreign region's
 * cell, and a roofed cell whose filling cuts off a column the door reached (plan 2026-12-21-land-plots-w3 Task 14a).
 */
export function homeRank(bot: Bot, ground: HomeGround, cells: readonly Vec3[]): number | null {
  if (cells.some((cell) => Math.abs(cell.x - ground.door.x) <= 1 && Math.abs(cell.z - ground.door.z) <= 1)) return null;
  // Asked inside the plot too: another owner's box may be made over it, and the placement core refuses that cell.
  if (cells.some((cell) => foreignRegionAt(bot, cell) !== null)) return null;
  if (!cells.every((cell) => regionHolds(ground.region, cell.x, cell.y, cell.z))) {
    return cells.some((cell) => anyRegionAt(bot, cell) !== null) ? 4 : 3;
  }
  const roofed = cells.map((cell) => ground.underRoof(cell));
  if (roofed.some(Boolean) && cutsOffFromDoor(ground, cells)) return null;
  if (!roofed.every(Boolean)) return 2;
  return cells.every((cell) => ground.enclosed(cell)) ? 0 : 1;
}

/** A cell a carried block may fill, wherever the bot stands: dry, and it shuts no lid, its own or the one under it. */
function isFreeSite(bot: Bot, itemName: string, cell: Vec3): boolean {
  return (
    isDryPlacementSite(bot.blockAt(cell), bot.version) &&
    !chestOpeningObstruction(bot, itemName, cell) &&
    !coversChestOrBed(bot, itemName, cell)
  );
}

/** The first solid face beside `cell` to set a block against; with `sees`, the first one in sight from `body`. */
function supportFor(bot: Bot, cell: Vec3, body: Vec3, sees?: FaceSight) {
  return findPlacementSupport(bot, cell, (block) => supportsFlatPlacement(block) && (sees === undefined || sees(body, cell, block.position)));
}

/** A chosen cell and the rank it was chosen at. */
type ChosenCell = PlacementCell & { readonly tier: number };

/**
 * The nearest clear cell around the bot with a solid neighbour to place
 * against, lowest rank first, then floor-supported cells before wall-supported
 * ones at the same distance.
 *
 * The seventh playthrough carried a crafting table it could not put down
 * for three calls running while a floor cell was demanded: a tunnel face
 * has walls on every side and no free floor, and the model walked off to
 * find open ground instead of crafting where it stood.
 */
function chooseCell(
  bot: Bot,
  itemName: string,
  maxRadius: number,
  { rank, sees }: CellRule,
  from: Standing = { feet: bot.entity.position.floored(), body: bot.entity.position },
): ChosenCell | null {
  const { feet, body } = from;
  let chosen: { readonly cell: ChosenCell; readonly distance: number; readonly onFloor: boolean } | null = null;
  for (const position of searchedCells(feet, maxRadius)) {
    const distance = position.distanceTo(feet);
    if (distance > NEARBY_PLACEMENT_REACH || cellIntersectsPlayerBody(position, body)) continue;
    if (!isFreeSite(bot, itemName, position)) continue;
    const beside = supportFor(bot, position, body);
    if (!beside) continue;
    const tier = rank(position);
    if (tier === null) continue;
    // A ray is cast only for a cell that could still be chosen.
    if (chosen !== null && (tier > chosen.cell.tier || (tier === chosen.cell.tier && distance > chosen.distance + 1e-9))) continue;
    const placement = sees === undefined ? beside : supportFor(bot, position, body, sees);
    if (!placement) continue;
    const { support, face } = placement;
    const onFloor = face.y === 1;
    const better =
      chosen === null ||
      tier < chosen.cell.tier ||
      distance < chosen.distance - 1e-9 ||
      (onFloor && !chosen.onFloor);
    if (better) chosen = { cell: { position, support, face, tier }, distance, onFloor };
  }
  return chosen?.cell ?? null;
}

/** The cells a choice looks at around `feet`, column by column, feet level first: the order breaks ties. */
function* searchedCells(feet: Vec3, maxRadius: number): Generator<Vec3> {
  for (let dx = -maxRadius; dx <= maxRadius; dx += 1) {
    for (let dz = -maxRadius; dz <= maxRadius; dz += 1) {
      for (const dy of SEARCH_HEIGHTS) yield feet.offset(dx, dy, dz);
    }
  }
}

/** Outside every region: the first pass of the chooser, the bot's own regions left for the second. */
const outsideEveryRegion = (bot: Bot): CellRank => (cell) => (anyRegionAt(bot, cell) === null ? 0 : null);
/** Anywhere but another owner's region: the second pass. */
const notForeign = (bot: Bot): CellRank => (cell) => (foreignRegionAt(bot, cell) === null ? 0 : null);

/** Furniture the bot puts down at home first: a station (crafting table, furnace) or a storage block (chest, shulker box). */
function isHomeFurniture(bot: Bot, itemName: string): boolean {
  return hasItemFamily(bot, itemName, "station") || hasItemFamily(bot, itemName, "storage");
}

/**
 * A station or a chest is set only against a face the bot sees, wherever it is (plan 2026-12-23-r62-fixes D1): a free cell
 * behind a wall is no cell for it. Other blocks have no sight rule.
 */
function sightRule(bot: Bot, itemName: string): { readonly sees?: FaceSight } {
  return isHomeFurniture(bot, itemName) ? { sees: faceSight(bot) } : {};
}

type CellChooser = (maxRadius: number, from?: Standing) => ChosenCell | null;

/**
 * The one rule for the cell a carried block goes to from a standing position. At home a table, a furnace or a chest goes
 * walled in first, then under the roof, then in the open plot, then outside (plan 2026-12-21-land-plots-w3 Task 14a), and only against a
 * face in sight from there (plan 2026-12-22-level6-d-fixes-runtime R10). Elsewhere: outside every protected region first,
 * the bot's own included: a block put down there could not be taken back up (live 2026-10-02: a crafting table left in
 * the doorway of her own house). Inside its own region only when nothing else is free; inside another owner's never (the
 * placement core refuses it as well, ADR-012). Elsewhere a station or a chest also takes only a face in sight (`sightRule`).
 * A home plot is read once for all the positions asked.
 */
function nearbyCellChooser(bot: Bot, itemName: string, read = homeReader(bot, itemName)): CellChooser {
  return (maxRadius: number, from: Standing = { feet: bot.entity.position.floored(), body: bot.entity.position }): ChosenCell | null => {
    const plot = read(from.feet);
    if (plot === null) {
      const rule = sightRule(bot, itemName);
      return (
        chooseCell(bot, itemName, maxRadius, { rank: outsideEveryRegion(bot), ...rule }, from) ??
        chooseCell(bot, itemName, maxRadius, { rank: notForeign(bot), ...rule }, from)
      );
    }
    return chooseCell(bot, itemName, maxRadius, { rank: plot.rank, sees: plot.ground.sees }, from);
  };
}

/** The home plot read for this item, by the home rules of this module. */
function homeReader(bot: Bot, itemName: string): PlotReader {
  return plotReader(bot, itemName, isHomeFurniture(bot, itemName), { ground: homeGround, rank: homeRank, cutsOff: cutsOffFromDoor });
}

/** How far a bot is sent for a spot where a workstation fits: a few steps, not a trek. */
export const STANDING_SPOT_RADIUS = 8;
/** Standing spots are looked for this far below and above the bot's feet. */
const STANDING_SPOT_HEIGHT = 3;

/** A cell a player stands in: feet and head clear and dry, something solid underneath that is not a liquid. */
function canStandAt(bot: Bot, feet: Vec3): boolean {
  const body = [bot.blockAt(feet), bot.blockAt(feet.offset(0, 1, 0))];
  const floor = bot.blockAt(feet.offset(0, -1, 0));
  if (body.some((block) => block === null || block.boundingBox !== "empty" || isLiquid(block))) return false;
  return floor !== null && supportsFlatPlacement(floor) && !isLiquid(floor);
}

/** The cells `across` blocks around `origin` on x and z and `up` blocks above and below it. */
export function* cellsAround(origin: Vec3, across: number, up: number): Generator<Vec3> {
  for (let dx = -across; dx <= across; dx += 1) {
    for (let dz = -across; dz <= across; dz += 1) {
      for (let dy = -up; dy <= up; dy += 1) yield origin.offset(dx, dy, dz);
    }
  }
}

/** The cells within `maxRadius` of the bot (three up or down) where a player can stand, nearest first. */
function standingSpots(bot: Bot, maxRadius: number): Vec3[] {
  const origin = bot.entity.position.floored();
  const spots: { readonly feet: Vec3; readonly distance: number }[] = [];
  for (const feet of cellsAround(origin, maxRadius, STANDING_SPOT_HEIGHT)) {
    const distance = feet.distanceTo(origin);
    if (distance <= maxRadius && canStandAt(bot, feet)) spots.push({ feet, distance });
  }
  return spots.sort((left, right) => left.distance - right.distance).map(({ feet }) => feet);
}

/**
 * The bot's body once it stands in the cell `feet`: in the middle of it, or, in its own cell, where the body is now, since
 * a walk there is over before it starts (run vg1: its body still on the cell it was to fill).
 */
const bodyAt = (bot: Bot, feet: Vec3) => (feet.equals(bot.entity.position.floored()) ? bot.entity.position : feet.offset(0.5, 0, 0.5));

/** One place something could be put down: its cells, and whether a player standing at `body` sees where it is set. */
export interface Footprint {
  readonly cells: readonly [Vec3, ...Vec3[]];
  readonly seenFrom: (body: Vec3) => boolean;
}

/**
 * The nearest standing spot of the home plot within `maxRadius` that sees one of these footprints it `reaches`, its own
 * body clear of it; null when none does. Straight-line, no path asked.
 */
export function findViewingSpot(
  bot: Bot,
  ground: HomeGround,
  footprints: readonly Footprint[],
  reaches: (feet: Vec3, cell: Vec3) => boolean,
  maxRadius = STANDING_SPOT_RADIUS,
): Vec3 | null {
  if (footprints.length === 0) return null;
  const sees = (feet: Vec3) => {
    const body = bodyAt(bot, feet);
    return footprints.some(
      ({ cells, seenFrom }) => reaches(feet, cells[0]) && !cells.some((cell) => cellIntersectsPlayerBody(cell, body)) && seenFrom(body),
    );
  };
  return standingSpots(bot, maxRadius).find((feet) => regionHolds(ground.region, feet.x, feet.y, feet.z) && sees(feet)) ?? null;
}

/** Whether the search of a bot standing at `feet` reaches `cell`, as `chooseCell` searches. */
function searchReaches(feet: Vec3, cell: Vec3): boolean {
  const offset = cell.minus(feet);
  return (
    Math.max(Math.abs(offset.x), Math.abs(offset.z)) <= NEARBY_SEARCH_RADIUS &&
    Math.abs(offset.y) <= Math.max(...SEARCH_HEIGHTS) &&
    cell.distanceTo(feet) <= NEARBY_PLACEMENT_REACH
  );
}

/** The roofed cells of the home plot whose rank is `wanted`, a station or a chest could go to from a spot within `maxRadius`, seen or not. */
function roofedFootprints(bot: Bot, itemName: string, { ground, rank }: PlotRead, maxRadius: number, wanted: (tier: number) => boolean): Footprint[] {
  const footprints: Footprint[] = [];
  for (const cell of cellsAround(bot.entity.position.floored(), maxRadius + NEARBY_SEARCH_RADIUS, STANDING_SPOT_HEIGHT + 1)) {
    // The roof is asked first: its reads are kept, and most cells of the box are under none.
    if (!regionHolds(ground.region, cell.x, cell.y, cell.z) || !ground.underRoof(cell) || !isFreeSite(bot, itemName, cell)) continue;
    const supports: Vec3[] = [];
    // Every face a block could be set against is noted; none is taken here.
    findPlacementSupport(bot, cell, (block) => {
      if (supportsFlatPlacement(block)) supports.push(block.position);
      return false;
    });
    if (supports.length > 0 && wanted(rank(cell) ?? -1)) {
      footprints.push({ cells: [cell], seenFrom: (body) => supports.some((support) => ground.sees(body, cell, support)) });
    }
  }
  return footprints;
}

/**
 * For a station or a chest at home: the nearest spot that sees a roofed cell of class `rank` (0 walled in, the bed's pair
 * too while the bot keeps to its room; 1 open to the plot), or, for "spare", a spot of that kept room that sees a walled-in
 * cell sparing the pair (rank exactly 0). Null when there is none; "spare" also while the bot may leave its room.
 */
function roofedViewingSpot(bot: Bot, itemName: string, maxRadius: number, rank: 0 | 1 | "spare", read: PlotReader): Vec3 | null {
  const plot = read(bot.entity.position.floored());
  if (plot === null) return null;
  const mayStand = rank === "spare" ? keptRoomSpot(bot, plot.ground) : () => true;
  if (mayStand === null) return null;
  const footprints = roofedFootprints(bot, itemName, plot, maxRadius, (tier) => (rank === "spare" ? tier === 0 : Math.floor(tier) === rank));
  return findViewingSpot(bot, plot.ground, footprints, (feet, cell) => mayStand(feet) && searchReaches(feet, cell), maxRadius);
}

/** The nearest standing spot, of those inside `within` when given, that the chooser takes any cell from. */
function nearestPlacingSpot(bot: Bot, maxRadius: number, choose: CellChooser, within?: ProtectedRegion, below = Infinity): Vec3 | null {
  // A spot takes a cell only when the cell's rank is under `below` (a bound on the tier, not on the distance).
  const takes = (feet: Vec3) =>
    (within === undefined || regionHolds(within, feet.x, feet.y, feet.z)) &&
    (choose(NEARBY_SEARCH_RADIUS, { feet, body: bodyAt(bot, feet) })?.tier ?? Infinity) < below;
  return standingSpots(bot, maxRadius).find(takes) ?? null;
}

/**
 * The nearest cell (straight-line, no path asked) where a player can stand and from which a block of this kind can
 * be placed the way `placeCarriedBlockNearby` does (the same rule about other players' areas, ADR-012), or null when
 * there is none within `maxRadius` blocks across and three up or down. At home a spot that sees a roofed cell comes
 * before any nearer one. Loaded blocks only.
 *
 * Live 2026-10-02: a bot logged in standing in water, and a bot leveling inside its own cut had no free cell either;
 * a player takes a few steps to open dry ground first. The caller walks there and places again.
 */
export function findStandingSpot(bot: Bot, maxRadius = STANDING_SPOT_RADIUS, itemName: string = CRAFTING_STATION): Vec3 | null {
  const read = homeReader(bot, itemName);
  return (
    roofedViewingSpot(bot, itemName, maxRadius, 0, read) ??
    roofedViewingSpot(bot, itemName, maxRadius, 1, read) ??
    nearestPlacingSpot(bot, maxRadius, nearbyCellChooser(bot, itemName, read))
  );
}

/**
 * The few steps before a station or a chest is put down at home: while the bot keeps to its room, inside it to a spot that
 * spares the bed's pair; then to a spot that sees a walled-in cell when none is in sight from here; then, unless a roofed
 * cell is in sight already, to a spot that sees a roofed cell open to the plot;
 * then, with nothing to take from here, to a spot that takes any cell; and when the cell from here is the room's last bed
 * pair (or a farther one), to a spot that keeps the pair. The pair ranks that far only while the bot may leave its room for
 * it (`furnitureRanker`: by day, with no hostile creature within reach). Spots of the home plot only: the home rule is
 * asked there.
 */
async function walkIntoSight(bot: Bot, itemName: string, maxRadius: number, read: PlotReader, walk: ViewWalk, signal?: AbortSignal): Promise<void> {
  const home = isHomeFurniture(bot, itemName) ? homePlotAt(bot, bot.entity.position.floored()) : null;
  if (home === null) return;
  const choose = nearbyCellChooser(bot, itemName, read);
  const here = () => choose(maxRadius);
  const roofedInSight = () => (here()?.tier ?? Infinity) <= 1;
  const walkThenForget = async (spot: Vec3 | null) => {
    if (spot === null) return;
    await walkToView(spot, walk, signal);
    read.forget();
  };
  if (here()?.tier === 0) return;
  await walkThenForget(roofedViewingSpot(bot, itemName, STANDING_SPOT_RADIUS, "spare", read));
  if (Math.floor(here()?.tier ?? Infinity) === 0) return;
  await walkThenForget(roofedViewingSpot(bot, itemName, STANDING_SPOT_RADIUS, 0, read));
  if (!roofedInSight()) await walkThenForget(roofedViewingSpot(bot, itemName, STANDING_SPOT_RADIUS, 1, read));
  // A roofed spot no route reaches must not hide ground the bot can walk to. A cell that is the room's last bed pair, or a
  // far one, is left for a spot that has a cell before them; with no cell at all, any spot of the plot does.
  const current = here();
  if (current === null || (current.tier >= LAST_BED_PAIR && current.tier < 3)) {
    const kept = nearestPlacingSpot(bot, STANDING_SPOT_RADIUS, choose, home, LAST_BED_PAIR);
    await walkThenForget(kept ?? (current === null ? nearestPlacingSpot(bot, STANDING_SPOT_RADIUS, choose, home) : null));
  }
}

/** A walk of the caller's to a standing spot. How it ended does not matter: what the bot sees from there does. */
export type ViewWalk = (spot: Vec3) => Promise<unknown>;

/** Walk to a spot that sees where something goes. A walk that fails leaves the choice to where the bot is; an abort ends the call. */
export async function walkToView(spot: Vec3 | null, walk: ViewWalk, signal?: AbortSignal): Promise<void> {
  if (spot === null) return;
  try {
    await walk(spot);
  } catch {
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
}

/**
 * Place one carried block on the nearest clear cell around the bot. Without `walk` the bot does not move; with it, a
 * station or a chest at home gets a few steps first when the cell worth taking is out of sight.
 *
 * A model underground cannot see which cells are free, and the first
 * playthrough spent a third of its calls guessing coordinates for a crafting
 * table. The cell is chosen here: clear, outside the bot's body, within
 * reach, with something solid to place against, nearest first.
 */
export async function placeCarriedBlockNearby(
  bot: Bot,
  itemName: string,
  options: {
    readonly maxRadius?: number;
    readonly signal?: AbortSignal;
    /** Told the cell right before the placement packet goes out (not at the choice): a caller cut off after it knows where its block may stand. */
    readonly onPlacementSent?: (cells: readonly Vec3[]) => void;
    readonly walk?: ViewWalk;
  } = {},
): Promise<NearbyPlacement> {
  const carried = () => bot.inventory.items().find((candidate) => candidate.name === itemName);
  if (!carried()) return { kind: "no_item" };
  const radius = options.maxRadius ?? NEARBY_SEARCH_RADIUS;
  // The home plot and its bed pair are read once between two walks.
  const read = homeReader(bot, itemName);
  if (options.walk) await walkIntoSight(bot, itemName, radius, read, options.walk, options.signal);
  // Read after the walk: the stack may have moved on the way.
  const item = carried();
  if (!item) return { kind: "no_item" };
  const cell = nearbyCellChooser(bot, itemName, read)(radius);
  if (!cell) return noCell(bot, itemName, radius);
  const result = await placeBlock(bot, {
    item,
    support: cell.support,
    face: cell.face,
    expectedCells: [cell.position],
    matches: (block) => block.name === itemName,
    signal: options.signal,
    onSent: () => options.onPlacementSent?.([cell.position]),
  });
  if (result.kind === "placed") return { kind: "placed", position: cell.position, block: result.block };
  return { kind: "failed", position: cell.position, error: result.error };
}

/** No cell: says when the only free cells lie in another player's area (refused for every placement, ADR-012), and the way to its nearest edge. */
function noCell(bot: Bot, itemName: string, radius: number): NearbyPlacement {
  // Every free cell in sight counts (a station's or a chest's cell is seen too), whatever region holds it: only to tell
  // that the free cells are all in another's area.
  const foreign = chooseCell(bot, itemName, radius, { rank: () => 0, ...sightRule(bot, itemName) });
  if (!foreign) return { kind: "no_cell" };
  const { x, y, z } = foreign.position;
  const area = protectedRegionAt(readProtectedRegions(bot), bot.game.dimension, x, y, z, bot.username);
  return area ? { kind: "no_cell", foreignArea: describeWayOut(bot, area) } : { kind: "no_cell" };
}

/**
 * "inside Finn's protected area 'name': go 6 blocks west to its edge first" (horizontal, nearest side) for a bot standing
 * in the area; a bot beside it (the free cells within reach are in it) has no edge to walk to.
 */
function describeWayOut(bot: Bot, area: ProtectedRegion): string {
  const feet = bot.entity.position.floored();
  const standsIn =
    feet.x >= area.min.x && feet.x <= area.max.x && feet.z >= area.min.z && feet.z <= area.max.z && feet.y >= area.min.y && feet.y <= area.max.y;
  const { label, owner } = areaWords(area);
  if (!standsIn) return `inside ${owner}'s protected area ${label} (you stand outside it): look for open ground elsewhere`;
  const ways = [
    { blocks: feet.x - area.min.x + 1, direction: "west" },
    { blocks: area.max.x - feet.x + 1, direction: "east" },
    { blocks: feet.z - area.min.z + 1, direction: "north" },
    { blocks: area.max.z - feet.z + 1, direction: "south" },
  ].sort((left, right) => left.blocks - right.blocks);
  const nearest = ways[0]!;
  return `inside ${owner}'s protected area ${label}: go ${nearest.blocks} blocks ${nearest.direction} to its edge first`;
}
