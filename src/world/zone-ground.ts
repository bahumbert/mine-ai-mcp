/**
 * What the loaded world shows of a zone's farms and pens (collaboration S1c, spec D2, D3, D5): the water cells beside
 * tilled soil, the middles of the fence rings with a gate, and what a stored farm or pen box still holds. What is not
 * loaded is not there.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isWater, liveBlockReader } from "../navigation/index.js";
import { cellKey } from "../utils/index.js";
import { tagsOf } from "./block-tags.js";
import { farmlandStateIds } from "./farmland.js";
import { HORIZONTAL } from "./liquid.js";
import { findLoadedBlockPositions } from "./loaded-block-scan.js";
import type { PlotBox } from "./plots.js";
import type { BlockCorner } from "./protected-regions.js";

/** The game's block tags of a pen's gate and of everything its ring is made of. */
const GATE_TAG = "fence_gates";
const RING_TAGS: ReadonlySet<string> = new Set([GATE_TAG, "fences", "walls"]);

/** Every loaded block of one of these states within `radius` of `feet` on x and z. */
function positionsOf(bot: Bot, feet: Vec3, radius: number, stateIds: ReadonlySet<number>): readonly Vec3[] {
  return findLoadedBlockPositions(bot, { center: feet, radius, stateIds, limit: Number.POSITIVE_INFINITY });
}

/** Every water cell beside tilled soil at its height, for the soil within `radius` of `feet` on x and z. */
export function farmWaters(bot: Bot, feet: Vec3, radius: number): BlockCorner[] {
  const read = liveBlockReader(bot);
  const waters = new Map<string, BlockCorner>();
  for (const soil of positionsOf(bot, feet, radius, farmlandStateIds(bot))) {
    for (const side of HORIZONTAL) {
      const { x, y, z } = soil.plus(side);
      if (isWater(read(x, y, z))) waters.set(cellKey({ x, y, z }), { x, y, z });
    }
  }
  return [...waters.values()];
}

/** Every state id of every block carrying one of these tags. */
function stateIdsTagged(bot: Bot, tags: ReadonlySet<string>): Set<number> {
  const ids = new Set<number>();
  for (const block of bot.registry.blocksArray) {
    if (!tagsOf(block.name, bot.version).some((tag) => tags.has(tag))) continue;
    for (let id = block.minStateId!; id <= block.maxStateId!; id++) ids.add(id);
  }
  return ids;
}

/** Whether every chunk of the box's columns is loaded: only then is what is missing from it evidence (spec D5). */
export function isAreaLoaded(bot: Bot, { min, max }: PlotBox): boolean {
  for (let x = min.x >> 4; x <= max.x >> 4; x++) {
    for (let z = min.z >> 4; z <= max.z >> 4; z++) if (!bot.world.getColumn(x, z)) return false;
  }
  return true;
}

/** Whether a cell of the box's columns, from one row below `y` to one above, holds one of these states. */
function holdsState(bot: Bot, { min, max }: PlotBox, y: number, stateIds: ReadonlySet<number>): boolean {
  const columnHolds = (x: number, z: number): boolean =>
    [y - 1, y, y + 1].some((row) => stateIds.has(bot.world.getBlockStateId(new Vec3(x, row, z))));
  for (let x = min.x; x <= max.x; x++) {
    for (let z = min.z; z <= max.z; z++) if (columnHolds(x, z)) return true;
  }
  return false;
}

/** Whether tilled soil is left in a farm's box, on the rows around its water (spec D5). */
export function holdsTilledSoil(bot: Bot, farm: PlotBox, y: number): boolean {
  return holdsState(bot, farm, y, farmlandStateIds(bot));
}

/** The ring's state ids of each game data, listed once: listing them walks every block, and a pass asks for each pen row. */
const ringStates = new WeakMap<Bot["registry"], ReadonlySet<number>>();

/** Whether a gate, fence or wall is left in a pen's box, on the rows around its middle (spec D5). */
export function holdsPenRing(bot: Bot, pen: PlotBox, y: number): boolean {
  let ids = ringStates.get(bot.registry);
  if (ids === undefined) ringStates.set(bot.registry, (ids = stateIdsTagged(bot, RING_TAGS)));
  return holdsState(bot, pen, y, ids);
}

/** Whether a pen's ring may run through the cell. */
function isRingCell(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block !== null && tagsOf(block.name, bot.version).some((tag) => RING_TAGS.has(tag));
}

/** The fence, gate and wall cells joined to `gate` on its row, or null once they span more than `maxSpan` on x or z. */
function ringFrom(bot: Bot, gate: Vec3, maxSpan: number): Map<string, Vec3> | null {
  const ring = new Map([[cellKey(gate), gate]]);
  let [minX, maxX, minZ, maxZ] = [gate.x, gate.x, gate.z, gate.z];
  // A Map's walk reaches the cells added during it.
  for (const cell of ring.values()) {
    for (const side of HORIZONTAL) {
      const next = cell.plus(side);
      if (ring.has(cellKey(next)) || !isRingCell(bot, next)) continue;
      [minX, maxX, minZ, maxZ] = [Math.min(minX, next.x), Math.max(maxX, next.x), Math.min(minZ, next.z), Math.max(maxZ, next.z)];
      if (maxX - minX >= maxSpan || maxZ - minZ >= maxSpan) return null;
      ring.set(cellKey(next), next);
    }
  }
  return ring;
}

/** The x and z ends of a ring. */
function spanOf(ring: ReadonlyMap<string, Vec3>): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const xs = [...ring.values()].map((cell) => cell.x);
  const zs = [...ring.values()].map((cell) => cell.z);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

/** Whether the ring keeps a cell from the outside: a walk round its span, four ways, does not reach every other cell. */
function closesIn(ring: ReadonlyMap<string, Vec3>, y: number): boolean {
  const { minX, maxX, minZ, maxZ } = spanOf(ring);
  const outside = new Set<string>();
  const queue = [{ x: minX - 1, z: minZ - 1 }];
  for (let cell = queue.pop(); cell !== undefined; cell = queue.pop()) {
    const { x, z } = cell;
    const key = cellKey({ x, y, z });
    if (x < minX - 1 || x > maxX + 1 || z < minZ - 1 || z > maxZ + 1 || outside.has(key) || ring.has(key)) continue;
    outside.add(key);
    queue.push(...HORIZONTAL.map((side) => ({ x: x + side.x, z: z + side.z })));
  }
  return outside.size + ring.size < (maxX - minX + 3) * (maxZ - minZ + 3);
}

/** The middle cells of a ring's span, the lower rounding first on each axis: one, two or four of them. */
function middlesOf(ring: ReadonlyMap<string, Vec3>, y: number): BlockCorner[] {
  const { minX, maxX, minZ, maxZ } = spanOf(ring);
  const roundings = (low: number, high: number) => [...new Set([Math.floor((low + high) / 2), Math.ceil((low + high) / 2)])];
  return roundings(minX, maxX).flatMap((x) => roundings(minZ, maxZ).map((z) => ({ x, y, z })));
}

/**
 * The middles of every fence ring holding a gate within `radius` of `feet`, at most `maxSpan` wide and closing in a cell.
 * One entry for each ring: its roundings, the lower first.
 */
export function penMiddles(bot: Bot, feet: Vec3, radius: number, maxSpan: number): BlockCorner[][] {
  const walked = new Set<string>();
  return positionsOf(bot, feet, radius, stateIdsTagged(bot, new Set([GATE_TAG]))).flatMap((gate) => {
    if (walked.has(cellKey(gate))) return [];
    const ring = ringFrom(bot, gate, maxSpan);
    if (ring === null) return [];
    for (const key of ring.keys()) walked.add(key);
    return closesIn(ring, gate.y) ? [middlesOf(ring, gate.y)] : [];
  });
}
