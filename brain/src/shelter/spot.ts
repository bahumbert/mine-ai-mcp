// The night shelter's ground: where a closed hole can be dug, why a column cannot hold one, which carried block roofs it.
import { isCanopy } from "../block-kinds.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { areaKey, type BlockArea, type BlockKind, type BotRuntime, type CarriedStack, type Position, type ProtectedArea } from "../runtime-client.ts";

/** Cells dug under her feet: she ends with her head two blocks under the ground and the roof a block above it. */
export const DEPTH = 3;
/** How far beside the hole's column a bed pocket reaches. */
export const POCKET_LENGTH = 2;
/** How far around her (blocks) a column fit for the hole is looked for: 13 x 13 = 169 columns. */
export const SEARCH_RADIUS = 6;
/** The best spots returned, cheapest first: the flow tries them in turn. */
export const MAX_CANDIDATES = 3;
/** A column whose estimated dig is longer than this is skipped: obsidian by hand is 3 x 250 s. */
const MAX_DIG_SECONDS = 60;
// Game knowledge, unmeasured here: the walking speed in blocks a second, and the bare-hand breaking rule (seconds =
// hardness x 1.5 when the block needs no tool, hardness x 5 when it needs one she lacks; Minecraft wiki "Breaking").
// The shelter equips no tool, so by hand is the case unless the runtime's dig equips one.
export const WALK_BLOCKS_PER_SECOND = 4.3;
const HAND_SECONDS_PER_HARDNESS = 1.5;
const WRONG_TOOL_SECONDS_PER_HARDNESS = 5;
/** A runtime that reports no hardness (older): the block counts as diggable at this hardness. */
const UNREPORTED_HARDNESS = 1;
/** The item family of the full blocks that fall when unsupported (`src/world/data/item-families/minecraft.json`). */
const FALLING_BLOCK_FAMILY = "falling_block";
/** How high above her head a solid block counts as cover (a roof, the rock over a mine). */
const COVER_HEIGHT = 24;

export type Face = "north" | "south" | "east" | "west";
/** A neighbour's offset and the face of it that looks back at the hole. */
const NEIGHBOURS: readonly (readonly [number, number, Face])[] = [[1, 0, "west"], [-1, 0, "east"], [0, 1, "north"], [0, -1, "south"]];
/** Feet heights tried in a column, from the height she stands at. */
const FEET_OFFSETS = [0, 1, -1, -2];

/** A horizontal direction (one of the four neighbours): the bed pocket opens that way. */
export interface BedDirection {
  readonly dx: number;
  readonly dz: number;
}

export interface SpotOptions {
  /** Also dig a one-cell-wide bed pocket beside the hole (2 cells long, 2 high), in a direction the pocket rules pass. */
  readonly bed?: boolean;
  /** The column under the bot comes first when a hole fits it (a bot in a walled cell: the one spot that takes no walk out). */
  readonly ownColumnFirst?: boolean;
  /** Where the walk to a spot is counted from, when the search is centred elsewhere: the bot's place. */
  readonly walkFrom?: Position;
}

export interface ShelterSpot extends Position {
  /** The ground block beside the roof cell that the roof is placed against, and which face of it. */
  readonly support: Position;
  readonly face: Face;
  /** The bed pocket's direction, when the search was asked for a bed and this column holds one. */
  readonly bed?: BedDirection;
  /**
   * Cells of the hole already open, from the top (0 to {@link DEPTH}): a hole dug before, a pit,
   * or a cave notch under a cap; she starts the hole standing on the first solid cell under them ({@link entryOf}).
   */
  readonly dug: number;
  /** Estimated seconds: the walk plus breaking the cells still solid. */
  readonly cost: number;
}

/** The cell she stands in to start the hole: under its open cells, on the first solid one (or on the hole's floor). */
export function entryOf(spot: ShelterSpot): Position {
  return { x: spot.x, y: spot.y - spot.dug, z: spot.z };
}

export type SpotReason = "open_walls" | "open_floor" | "too_hard" | "unknown_cells" | "protected" | "occupied" | "no_support" | "no_room" | "no_bed_room";
export interface SpotSearch {
  /** The cheapest spots first, at most {@link MAX_CANDIDATES}. */
  readonly spots: readonly ShelterSpot[];
  /** Columns that failed, by the first rule each failed at its best height. */
  readonly reasons: Readonly<Record<SpotReason, number>>;
  readonly columns: number;
}

/** The box `shelterSpots` needs read around `from`: the search columns, one more for their walls, and the cells under the lowest hole. */
export function shelterBox(from: Position, options: SpotOptions = {}): { readonly min: Position; readonly max: Position } {
  const x = Math.floor(from.x);
  const y = Math.floor(from.y);
  const z = Math.floor(from.z);
  const reach = SEARCH_RADIUS + 1 + (options.bed === true ? 2 : 0);
  return { min: { x: x - reach, y: y - 2 - DEPTH - 1, z: z - reach }, max: { x: x + reach, y: y + 2, z: z + reach } };
}

type CellState = "solid" | "open" | "fluid" | "unknown";

/** The kind of the block at a cell; undefined for a cell outside the read or a name with no kind. */
function kindAt(area: BlockArea, x: number, y: number, z: number): BlockKind | undefined {
  const name = area.blocks.get(areaKey(x, y, z));
  return name === undefined ? undefined : area.kinds[name];
}

/** What a cell is, from the box read's kinds: a cell outside the read or of an unknown kind is `unknown`, never open or solid. */
function cellState(area: BlockArea, x: number, y: number, z: number): CellState {
  const kind = kindAt(area, x, y, z);
  if (kind === undefined || kind.known === false) return "unknown";
  if (kind.fluid === true) return "fluid";
  return kind.solid ? "solid" : "open";
}

/** A column and the feet height chosen for its hole; `dug` are the cells dug from the top (`feet - 1`) down. */
interface Column {
  readonly area: BlockArea;
  readonly x: number;
  readonly z: number;
  readonly feet: number;
}

const dugHeights = (column: Column) => Array.from({ length: DEPTH }, (_, index) => column.feet - 1 - index);
const stateIn = (column: Column, dx: number, y: number, dz: number) => cellState(column.area, column.x + dx, y, column.z + dz);
const dugStates = (column: Column) => dugHeights(column).map((y) => stateIn(column, 0, y, 0));
/** A neighbour of a dug cell: its offset, height and state; `inside` for the cells she stands and breathes in (not the top one). */
interface Wall {
  readonly dx: number;
  readonly dz: number;
  readonly y: number;
  readonly state: CellState;
  readonly inside: boolean;
}

/**
 * The four neighbours of each dug cell. `skip`: the bed direction whose pocket cells at the inside heights are not walls
 * of the shaft (the pocket's own rules hold them instead).
 */
function wallStates(column: Column, skip?: BedDirection): Wall[] {
  return dugHeights(column).flatMap((y, index) =>
    NEIGHBOURS.filter(([dx, dz]) => !(index > 0 && skip !== undefined && dx === skip.dx && dz === skip.dz)).map(([dx, dz]): Wall => ({ dx, dz, y, state: stateIn(column, dx, y, dz), inside: index > 0 })),
  );
}

/**
 * The feet height of a column's hole: the first of her height, one up, one down, two down whose feet and head cells are
 * open. A solid floor comes first (a slope: the ground she can stand on); else a floor that is not solid, which makes
 * the column a hole dug before or a cave, which the checks then name.
 */
function bestFeetHeight(area: BlockArea, x: number, z: number, height: number): number | null {
  for (const onSolidFloor of [true, false]) {
    for (const offset of FEET_OFFSETS) {
      const feet = height + offset;
      if (cellState(area, x, feet, z) !== "open" || cellState(area, x, feet + 1, z) !== "open") continue;
      if ((cellState(area, x, feet - 1, z) === "solid") === onSolidFloor) return feet;
    }
  }
  return null;
}

/** Whether a cell the column needs to stand in was never read (an unloaded chunk), so "no room" would be a guess. */
function standingCellUnknown(area: BlockArea, x: number, z: number, height: number): boolean {
  return FEET_OFFSETS.some((offset) => [0, 1].some((up) => cellState(area, x, height + offset + up, z) === "unknown"));
}

const hasUnknownCell = (column: Column) =>
  dugStates(column).includes("unknown") || stateIn(column, 0, column.feet - 1 - DEPTH, 0) === "unknown" || wallStates(column).some((wall) => wall.state === "unknown");

/**
 * A dug cell that is fluid, a wall of the cells she is in that is not solid, a fluid beside the roof cell (it would flood
 * in once dug). `skip`: the bed direction tried, whose two pocket cells in the shaft's wall are not walls of the shaft.
 */
function hasOpenWalls(column: Column, skip?: BedDirection): boolean {
  if (dugStates(column).includes("fluid")) return true;
  return wallStates(column, skip).some(({ dx, dz, y, state, inside }) => {
    if (!inside) return state === "fluid";
    return skip === undefined ? state !== "solid" : !fixedCube(column, dx, y, dz);
  });
}

/** The cell under the hole not solid, or an open cell under a solid dug one (a cave inside the hole). */
function hasOpenFloor(column: Column): boolean {
  if (stateIn(column, 0, column.feet - 1 - DEPTH, 0) !== "solid") return true;
  const states = dugStates(column);
  const firstSolid = states.indexOf("solid");
  return firstSolid >= 0 && states.slice(firstSolid).includes("open");
}

const dugCount = (column: Column) => dugStates(column).filter((state) => state === "open").length;
const dugCells = (column: Column): Position[] => dugHeights(column).map((y) => ({ x: column.x, y, z: column.z }));

/** Seconds to break the solid cells of `cells` by hand; Infinity when one cannot be broken. */
function digSecondsAt(area: BlockArea, cells: readonly Position[]): number {
  let seconds = 0;
  for (const { x, y, z } of cells) {
    const kind = kindAt(area, x, y, z);
    if (kind === undefined || !kind.solid) continue;
    if (kind.hardness === null) return Number.POSITIVE_INFINITY;
    seconds += (kind.hardness ?? UNREPORTED_HARDNESS) * (kind.harvest === null ? HAND_SECONDS_PER_HARDNESS : WRONG_TOOL_SECONDS_PER_HARDNESS);
  }
  return seconds;
}

/** The cells a hole and its bed pocket (none without a bed direction) take to dig: what its dig costs. */
const digCells = (column: Column, bed?: BedDirection): Position[] => [...dugCells(column), ...pocketOf(column, bed)];

const isTooHard = (column: Column, bed?: BedDirection) => digSecondsAt(column.area, digCells(column, bed)) > MAX_DIG_SECONDS;

const isInArea = ({ min, max }: ProtectedArea, x: number, y: number, z: number) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
const isProtected = (column: Column, areas: readonly ProtectedArea[], bed?: BedDirection) =>
  [...dugHeights(column), column.feet, column.feet + 1].some((y) => areas.some((area) => isInArea(area, column.x, y, column.z))) ||
  pocketOf(column, bed).some(({ x, y, z }) => areas.some((area) => isInArea(area, x, y, z)));

/** Someone floored into the column (the shaft's or a bed pocket's) between the hole's floor and its head cell. */
const isOccupied = (column: Column, occupants: readonly Position[], bed?: BedDirection) => {
  const columns = [{ x: column.x, z: column.z }, ...pocketOf(column, bed)];
  return occupants.some((at) => columns.some((c) => Math.floor(at.x) === c.x && Math.floor(at.z) === c.z) && Math.floor(at.y) >= column.feet - DEPTH && Math.floor(at.y) <= column.feet + 1);
};

/** The solid neighbour of the roof cell that the roof block is placed against. */
function supportOf(column: Column): { readonly support: Position; readonly face: Face } | null {
  const roof = column.feet - 1;
  const found = NEIGHBOURS.find(([dx, dz]) => stateIn(column, dx, roof, dz) === "solid");
  return found === undefined ? null : { support: { x: column.x + found[0], y: roof, z: column.z + found[1] }, face: found[2] };
}

/** The bed pocket's cells in dig order: the near pair (its floor row, then its head row), then the far pair; none without a bed. */
function pocketOf(column: Column, bed: BedDirection | undefined): Position[] {
  return bed === undefined ? [] : pocketCellsOf(column.x, column.feet, column.z, bed);
}

function pocketCellsOf(x: number, feet: number, z: number, bed: BedDirection): Position[] {
  return [1, 2].flatMap((k) => [feet - DEPTH, feet - DEPTH + 1].map((y) => ({ x: x + k * bed.dx, y, z: z + k * bed.dz })));
}

/** Whether the block at a column-relative cell falls (absent from an older runtime: not falling). */
const fallsAt = (column: Column, dx: number, y: number, dz: number) =>
  kindAt(column.area, column.x + dx, y, column.z + dz)?.falls === true;

/** A solid full cube that does not fall: a wall, a ceiling or a shaft wall the bed rules hold. */
const fixedCube = (column: Column, dx: number, y: number, dz: number) =>
  stateIn(column, dx, y, dz) === "solid" && kindAt(column.area, column.x + dx, y, column.z + dz)?.fullCube === true && !fallsAt(column, dx, y, dz);

/**
 * Whether the bed pocket's walls hold, for each of its two cells: a full solid floor under, a fixed ceiling over the
 * near pair, the pocket's own cells not falling, fixed walls beside at both heights; and a fixed end wall beyond the far pair at both heights.
 */
function pocketFits(column: Column, bed: BedDirection): boolean {
  const low = column.feet - DEPTH;
  const rows = [low, low + 1];
  for (const k of [1, 2]) {
    const [px, pz] = [k * bed.dx, k * bed.dz];
    if (stateIn(column, px, low - 1, pz) !== "solid" || kindAt(column.area, column.x + px, low - 1, column.z + pz)?.fullCube !== true) return false;
    if (!fixedCube(column, px, column.feet - 1, pz)) return false;
    if (rows.some((y) => fallsAt(column, px, y, pz))) return false;
    if (!rows.every((y) => [1, -1].every((side) => fixedCube(column, px + side * bed.dz, y, pz + side * bed.dx)))) return false;
  }
  return rows.every((y) => fixedCube(column, 3 * bed.dx, y, 3 * bed.dz));
}

/**
 * The first rule the column fails in the order a model reads the counts (unknown cells, water and caves, floor,
 * hardness, protection, occupancy, support). `bed` adds the pocket's cells to the unknown, hardness, protection and
 * occupancy checks; `wallsOpen` says whether the walls, or the fluid in the hole, make the column open.
 */
function columnRule(column: Column, input: SearchInput, bed: BedDirection | undefined, wallsOpen: () => boolean): SpotReason | null {
  const pocket = pocketOf(column, bed);
  if (hasUnknownCell(column) || pocket.some(({ x, y, z }) => cellState(input.area, x, y, z) === "unknown")) return "unknown_cells";
  if (wallsOpen()) return "open_walls";
  if (hasOpenFloor(column)) return "open_floor";
  if (isTooHard(column, bed)) return "too_hard";
  if (isProtected(column, input.areas, bed)) return "protected";
  if (isOccupied(column, input.occupants, bed)) return "occupied";
  return supportOf(column) === null ? "no_support" : null;
}

/**
 * The first rule the column fails when its hole is dug with the bed pocket `bed` (none: the hole alone).
 */
function failedRule(column: Column, input: SearchInput, bed?: BedDirection): SpotReason | null {
  const pocket = pocketOf(column, bed);
  const rule = columnRule(column, input, bed, () => hasOpenWalls(column, bed) || pocket.some(({ x, y, z }) => cellState(input.area, x, y, z) === "fluid"));
  if (rule !== null) return rule;
  return bed !== undefined && !pocketFits(column, bed) ? "no_bed_room" : null;
}

interface SearchInput {
  readonly area: BlockArea;
  readonly from: Position;
  readonly walkFrom: Position;
  readonly areas: readonly ProtectedArea[];
  readonly occupants: readonly Position[];
}

/** The bed directions in the order the search tries them (the same order as the hole's neighbours). */
const BED_DIRECTIONS: readonly BedDirection[] = NEIGHBOURS.map(([dx, dz]) => ({ dx, dz }));

function spotAt(column: Column, cost: number, bed: BedDirection | undefined): ShelterSpot {
  const spot = { x: column.x, y: column.feet, z: column.z, ...supportOf(column)!, dug: dugCount(column), cost };
  return bed === undefined ? spot : { ...spot, bed };
}

/**
 * The reason of a column with a bed that no direction passes: the shaft's own rule when the shaft alone fails (the
 * same {@link columnRule} with no pocket); else a pocket's rule-1 reason (unknown cells, open walls) when one direction
 * failed on it; else `no_bed_room`.
 */
function noBedReason(column: Column, input: SearchInput, reasons: readonly SpotReason[]): SpotReason {
  const shaft = columnRule(column, input, undefined, () => dugStates(column).includes("fluid"));
  return shaft ?? reasons.find((reason) => reason === "unknown_cells" || reason === "open_walls") ?? "no_bed_room";
}

/**
 * A spot, or the reason the column at `x z` holds none. With `bed`, the first direction (in {@link BED_DIRECTIONS} order)
 * whose pocket passes makes the spot; when none passes, {@link noBedReason} names the column.
 */
function spotOrReason(input: SearchInput, x: number, z: number, bed: boolean): ShelterSpot | SpotReason {
  const { area, from } = input;
  const feet = bestFeetHeight(area, x, z, Math.floor(from.y));
  if (feet === null) return standingCellUnknown(area, x, z, Math.floor(from.y)) ? "unknown_cells" : "no_room";
  const column: Column = { area, x, z, feet };
  const walk = Math.hypot(x - Math.floor(input.walkFrom.x), z - Math.floor(input.walkFrom.z)) / WALK_BLOCKS_PER_SECOND;
  const reasons: SpotReason[] = [];
  for (const direction of bed ? BED_DIRECTIONS : [undefined]) {
    const reason = failedRule(column, input, direction);
    if (reason === null) return spotAt(column, walk + digSecondsAt(area, digCells(column, direction)), direction);
    reasons.push(reason);
  }
  return bed ? noBedReason(column, input, reasons) : reasons[0]!;
}

/**
 * The best places within {@link SEARCH_RADIUS} of `from` to dig a hole {@link DEPTH} deep that stays closed, cheapest
 * first (estimated seconds, then distance; `options.ownColumnFirst` puts the column under `from` ahead), and for the
 * columns that do not qualify the first rule each failed.
 * `occupants`: where players and mobs stand, from the status (two bots never share a 1x1 hole). `options.bed`: a
 * column only qualifies with a bed pocket beside its hole (`no_bed_room` when none does).
 */
export function shelterSpots(
  area: BlockArea,
  from: Position,
  areas: readonly ProtectedArea[],
  occupants: readonly Position[] = [],
  options: SpotOptions = {},
): SpotSearch {
  const input: SearchInput = { area, from, walkFrom: options.walkFrom ?? from, areas, occupants };
  const reasons: Record<SpotReason, number> = { open_walls: 0, open_floor: 0, too_hard: 0, unknown_cells: 0, protected: 0, occupied: 0, no_support: 0, no_room: 0, no_bed_room: 0 };
  const spots: ShelterSpot[] = [];
  const [fx, fz] = [Math.floor(from.x), Math.floor(from.z)];
  for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx += 1) {
    for (let dz = -SEARCH_RADIUS; dz <= SEARCH_RADIUS; dz += 1) {
      const outcome = spotOrReason(input, fx + dx, fz + dz, options.bed === true);
      if (typeof outcome === "string") reasons[outcome] += 1;
      else spots.push(outcome);
    }
  }
  const distance = (spot: ShelterSpot) => Math.hypot(spot.x - fx, spot.z - fz);
  const isAhead = (spot: ShelterSpot) => Number(options.ownColumnFirst === true && spot.x === fx && spot.z === fz);
  spots.sort((a, b) => isAhead(b) - isAhead(a) || a.cost - b.cost || distance(a) - distance(b));
  return { spots: spots.slice(0, MAX_CANDIDATES), reasons, columns: (2 * SEARCH_RADIUS + 1) ** 2 };
}

const REASON_WORDS: Readonly<Record<SpotReason, string>> = {
  open_walls: "water or open walls",
  open_floor: "cave or open floor",
  too_hard: "too hard or unbreakable",
  unknown_cells: "unknown cells",
  protected: "protected",
  occupied: "someone in it",
  no_support: "nothing to roof against",
  no_room: "no room to stand",
  no_bed_room: "no room for a bed beside the hole",
};

/**
 * The failure text for a search with no spot: how many columns failed for which reason, largest first, then the
 * closing words for the call that digs the shelter (`sleep` when a bed is carried: the night menu hides `dig_shelter`).
 */
export function describeNoSpot(search: SpotSearch, call: "dig_shelter" | "sleep" = "dig_shelter"): string {
  const counts = (Object.keys(REASON_WORDS) as SpotReason[])
    .filter((reason) => search.reasons[reason] > 0)
    .sort((a, b) => search.reasons[b] - search.reasons[a])
    .map((reason) => `${search.reasons[reason]} ${REASON_WORDS[reason]}`);
  const closing = call === "sleep" ? "call sleep there" : "dig_shelter there";
  return `no ground near here to dig a closed hole in (of ${search.columns} columns up to ${SEARCH_RADIUS} blocks along each axis: ${counts.join(", ")}): go_to another patch of dry, solid ground and ${closing}`;
}

/**
 * The carried block she roofs the hole with: a full solid cube that does not fall, never one of `needed` (the
 * objective's materials), the largest stack first (ties by name); null when she carries none. `kinds` are the
 * runtime's block kinds of the carried names.
 */
export function roofBlock(inventory: readonly CarriedStack[], kinds: Readonly<Record<string, BlockKind>>, needed: ReadonlySet<string> = new Set()): string | null {
  return roofKinds(inventory, kinds, needed)[0]?.name ?? null;
}

/**
 * Every carried kind that can roof or plug a hole, most carried first (ties by name): `roofBlock` is its first. A small home's
 * doorway may take two kinds, so it reads the whole list.
 */
export function roofKinds(inventory: readonly CarriedStack[], kinds: Readonly<Record<string, BlockKind>>, needed: ReadonlySet<string> = new Set(), unused: ReadonlySet<string> = new Set()): readonly { readonly name: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const stack of inventory) {
    const kind = kinds[stack.name];
    const roofs = kind?.solid === true && kind.fullCube === true && stack.families?.includes(FALLING_BLOCK_FAMILY) !== true;
    if (roofs && !needed.has(stack.name) && !unused.has(stack.name)) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count }));
}

/**
 * Whether something solid is over her head (canopy does not count): underground or under a roof the night is no worse
 * than the day (live 2026-10-07: Ayla, at night in a mine shaft, found no ground to dig a hole in).
 */
export function coverOver(area: BlockArea, at: Position): boolean {
  const x = Math.floor(at.x);
  const z = Math.floor(at.z);
  const head = Math.floor(at.y) + 1;
  for (let y = head + 1; y <= head + COVER_HEIGHT; y += 1) {
    const kind = kindAt(area, x, y, z);
    if (kind?.solid === true && !isCanopy(kind)) return true;
  }
  return false;
}

/** Reads the column over her head; read by P4-18 T1a (plan 2026-11-08-p4-18), no effect until then. */
export async function underCover(runtime: BotRuntime, at: Position): Promise<boolean> {
  const x = Math.floor(at.x);
  const z = Math.floor(at.z);
  const head = Math.floor(at.y) + 1;
  return coverOver(await runtime.blocksIn({ x, y: head + 1, z }, { x, y: head + COVER_HEIGHT, z }), at);
}

/**
 * The cells whose state decides whether the hole stays closed and dry: the {@link DEPTH} dug cells and the four
 * neighbours of each, and with a bed the pocket's cells and the neighbours of each. The flow reads them one by one
 * before walking to the spot (`cellsAt`: a waterlogged block shows only per cell, never in a box's per-name kinds).
 */
export function spotCells(spot: ShelterSpot): readonly Position[] {
  const hole = Array.from({ length: DEPTH }, (_, index) => spot.y - 1 - index).flatMap((y) => [
    { x: spot.x, y, z: spot.z },
    ...NEIGHBOURS.map(([dx, dz]) => ({ x: spot.x + dx, y, z: spot.z + dz })),
  ]);
  const pocket = pocketCells(spot).flatMap((cell) => [cell, ...NEIGHBOURS.map(([dx, dz]) => ({ x: cell.x + dx, y: cell.y, z: cell.z + dz }))]);
  const unique = new Map<string, Position>();
  for (const cell of [...hole, ...pocket]) unique.set(areaKey(cell.x, cell.y, cell.z), cell);
  return [...unique.values()];
}

/** The bed pocket's cells in dig order (near pair then far pair, each low then high); none without a bed. */
export function pocketCells(spot: ShelterSpot): readonly Position[] {
  return spot.bed === undefined ? [] : pocketCellsOf(spot.x, spot.y, spot.z, spot.bed);
}

/** Her feet in the column of the surface cell `surface` and under it, however deep. */
function isUnderSurface(position: Position, surface: Position): boolean {
  return Math.floor(position.x) === surface.x && Math.floor(position.z) === surface.z && Math.floor(position.y) < surface.y;
}

/**
 * Whether `position` is in the shaft of a hole `depth` cells deep dug from `surface`: under it, and not a whole block
 * under the floor. A floor lower than a full block (soul sand, mud) leaves her feet inside that block; feet a block
 * further down are in a cave under the hole.
 */
export function isInShaft(position: Position, surface: Position, depth: number): boolean {
  return isUnderSurface(position, surface) && position.y > surface.y - depth - 1;
}

/** The dimension of a remembered hole whose record names none: a record saved before it was kept. */
const UNRECORDED_DIMENSION = "overworld";

/** A hole the memory holds: its surface cell, the depth dug and the dimension it is in. */
export interface HeldHole extends Position {
  readonly depth: number;
  readonly dimension?: string;
}

/** Whether `dimension` is the one `hole` was dug in: the same coordinates in another dimension are another place. */
export const isInHoleDimension = (dimension: string, hole: HeldHole): boolean => sameDimension(dimension, hole.dimension ?? UNRECORDED_DIMENSION);

/** Her remembered hole as read now, whole and closed below its roof. */
export interface MyHole {
  /** The solid wall of the roof cell a roof is set against, and which face of it. */
  readonly support: Position;
  readonly face: Face;
  /** The solid block over the shaft; null when it is open. */
  readonly roof: string | null;
  /** The direction of the bed pocket her feet are in; absent on the shaft floor. */
  readonly pocket?: BedDirection;
}

/** `shaft` on the hole's floor, the direction of the bed pocket (full depth only) whose floor row her feet are on, else null. */
function placeInHole(position: Position, hole: HeldHole): "shaft" | BedDirection | null {
  const feet = feetCell(position);
  if (feet.y !== hole.y - hole.depth) return null;
  const [dx, dz] = [feet.x - hole.x, feet.z - hole.z];
  if (dx === 0 && dz === 0) return "shaft";
  if (hole.depth < DEPTH || (dx !== 0 && dz !== 0) || Math.max(Math.abs(dx), Math.abs(dz)) > POCKET_LENGTH) return null;
  return { dx: Math.sign(dx), dz: Math.sign(dz) };
}

/** The cells around a bed pocket toward `way`: under and over its two cells, beside both rows, and beyond its far end. */
function pocketShell(hole: Position, way: BedDirection): Position[] {
  const rows = [hole.y - DEPTH, hole.y - DEPTH + 1];
  const at = (along: number, side: number, y: number): Position => ({ x: hole.x + along * way.dx + side * way.dz, y, z: hole.z + along * way.dz + side * way.dx });
  const around = [1, 2].flatMap((along) => [at(along, 0, hole.y - DEPTH - 1), at(along, 0, hole.y - 1), ...rows.flatMap((y) => [at(along, 1, y), at(along, -1, y)])]);
  return [...around, ...rows.map((y) => at(POCKET_LENGTH + 1, 0, y))];
}

/** Each cell as `solid`, `open`, or `unsafe` (unloaded, water or another fluid), with its block's name; null when the read failed. */
async function readHoleCells(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, cells: readonly Position[]): Promise<readonly { readonly name: string; readonly state: "solid" | "open" | "unsafe" }[] | null> {
  const read = await runtime.cellsAt(cells).catch(() => null);
  if (read === null) return null;
  const kinds = await runtime.blockKinds(read.map((cell) => cell.name)).catch(() => null);
  if (kinds === null) return null;
  return read.map(({ name, loaded, holdsWater }) => {
    const unsafe = !loaded || holdsWater === true || kinds[name]?.fluid === true;
    return { name, state: unsafe ? "unsafe" : kinds[name]?.solid === true ? "solid" : "open" };
  });
}

/** Whether the bed pocket toward `way` is closed all round; its own two cells may hold a bed or air, never a fluid. */
async function isClosedPocket(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, hole: Position, way: BedDirection): Promise<boolean> {
  const shell = pocketShell(hole, way);
  const cells = await readHoleCells(runtime, [...shell, ...pocketCellsOf(hole.x, hole.y, hole.z, way)]);
  return cells !== null && cells.every((cell, index) => cell.state !== "unsafe" && (index >= shell.length || cell.state === "solid"));
}

/**
 * Her remembered hole when her feet are on its floor (the shaft's, or a bed pocket's) and it is still whole: every cell
 * read is loaded and dry, a wall of the roof cell is solid, and each side of the two lower cells is solid or opens on a
 * closed bed pocket. Null otherwise, a failed read included. The one test of `dig_shelter` and the way-out line.
 */
export async function readMyHole(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, status: { readonly position: Position; readonly dimension: string }, hole: HeldHole): Promise<MyHole | null> {
  if (hole.depth < 1 || !isInHoleDimension(status.dimension, hole)) return null;
  const place = placeInHole(status.position, hole);
  if (place === null) return null;
  const top = hole.y - 1;
  const walls = NEIGHBOURS.map(([dx, dz, face]) => ({ cell: { x: hole.x + dx, y: top, z: hole.z + dz }, face }));
  const sides = BED_DIRECTIONS.flatMap(({ dx, dz }) => [0, 1].map((up) => ({ x: hole.x + dx, y: hole.y - DEPTH + up, z: hole.z + dz })));
  const cells = await readHoleCells(runtime, [{ x: hole.x, y: top, z: hole.z }, ...walls.map((wall) => wall.cell), ...sides]);
  if (cells === null || cells.some((cell) => cell.state === "unsafe")) return null;
  const wall = walls.find((_, index) => cells[1 + index]!.state === "solid");
  if (wall === undefined) return null;
  const firstSide = 1 + walls.length;
  const isOpened = (way: BedDirection, index: number) =>
    (place !== "shaft" && place.dx === way.dx && place.dz === way.dz) || [0, 1].some((up) => cells[firstSide + 2 * index + up]!.state === "open");
  for (const way of BED_DIRECTIONS.filter(isOpened)) {
    if (!await isClosedPocket(runtime, hole, way)) return null;
  }
  const roof = cells[0]!.state === "solid" ? cells[0]!.name : null;
  return { support: wall.cell, face: wall.face, roof, ...(place !== "shaft" && { pocket: place }) };
}

/** Whether `position` is on the floor row of the bed pocket (the cells she lies in, not its head row). */
export function isInPocket(position: Position, spot: ShelterSpot): boolean {
  const [x, y, z] = [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)];
  return pocketCells(spot).some((cell) => cell.x === x && cell.y === y && cell.z === z && y === spot.y - DEPTH);
}

/**
 * Whether the shelter still has her in its hole: anywhere down its column (a bot whose floor went is still down there,
 * and the shelter climbs her out), or on the floor row of its bed pocket.
 */
export function isInHole(position: Position, spot: ShelterSpot): boolean {
  return isUnderSurface(position, spot) || isInPocket(position, spot);
}

/** A bot's box rests on the block under it up to this far above that block's top (navigation's own allowance: a path block, farmland). */
const FEET_LIFT = 0.125;

/** The cell a bot's feet are in: a bot on a path block or farmland is read in the cell above the block it rests on. */
export function feetCell(position: Position): Position {
  return { x: Math.floor(position.x), y: Math.floor(position.y + FEET_LIFT), z: Math.floor(position.z) };
}

/** A solid block that fills its cell: a full cube, or a block whose shape is not stated (not a slab or a stair). */
const isFullSolid = (area: BlockArea, x: number, y: number, z: number) => cellState(area, x, y, z) === "solid" && kindAt(area, x, y, z)?.fullCube !== false;

/** A closed cell: the cell a bot stands in, whether a solid full cube closes its top, and the block a roof can be set against. */
export interface ClosedCell {
  readonly cell: Position;
  readonly capped: boolean;
  readonly support: { readonly support: Position; readonly face: Face } | null;
}

/**
 * The closed cell her feet stand in, read from the box: the four side cells at feet and head height are full solid
 * blocks, and the feet and head cells are open (neither solid, fluid nor unknown). `capped`: a full solid cube over
 * the head. `support`: the first neighbour of the cell over the head that is solid, the block a roof is set against
 * when the top is open. Null when the cell is not closed or a cell of it was not read.
 */
export function closedCell(area: BlockArea, at: Position): ClosedCell | null {
  const cell = feetCell(at);
  const { x, y, z } = cell;
  const walls = NEIGHBOURS.every(([dx, dz]) => [y, y + 1].every((height) => isFullSolid(area, x + dx, height, z + dz)));
  if (!walls || cellState(area, x, y, z) !== "open" || cellState(area, x, y + 1, z) !== "open") return null;
  const support = NEIGHBOURS.find(([dx, dz]) => cellState(area, x + dx, y + 2, z + dz) === "solid");
  return {
    cell,
    capped: isFullSolid(area, x, y + 2, z),
    support: support === undefined ? null : { support: { x: x + support[0], y: y + 2, z: z + support[1] }, face: support[2] },
  };
}
