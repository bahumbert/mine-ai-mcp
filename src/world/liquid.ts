/**
 * What a bucket needs to know about liquid in the world.
 *
 * The bucket action and the casting step both scoop, pour, and count what the
 * pour made, so the facts they share live here rather than in either of them:
 * which state is a source, which flowing cell is fed by which source, where a
 * pour from here would land, and what water landing on lava turned into once
 * it stopped spreading.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isLiquid, isReplaceableForPlacement } from "./block-classification.js";
import { STANDING_EYE_HEIGHT } from "./block-visibility.js";
import type { WorldBlock } from "./placement.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge, type WorldAgeOptions } from "./world-age.js";

/** The game's two fluids: the one list the bucket action's input, its items and its source checks all read. */
export const LIQUIDS = ["water", "lava"] as const;
export type LiquidName = (typeof LIQUIDS)[number];

/** How far around a pour the blocks it makes are counted. */
const FORMATION_RADIUS = 10;
/** How long a pour is given to finish spreading before its formations are counted. */
const SPREAD_TIMEOUT_TICKS = 100;
/**
 * How far a fill will trace a flow back to the source feeding it. A model that
 * names a cell it saw water in is usually a few blocks downstream of the
 * source; beyond a few cells it is naming somewhere else entirely.
 */
const FLOW_TRACE_CELLS = 4;

/** How far the server lets a use ray reach from the eye. */
export const USE_RAY_REACH = 4.5;
/** Ray-walk granularity: a twentieth of a block cannot skip a cell. */
const RAY_STEP = 0.05;

export const HORIZONTAL = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)] as const;

/** The liquids that wet farmland: a source of the other one beside farmland waters nothing. */
const FARMLAND_LIQUIDS: readonly LiquidName[] = ["water"];

/** Whether a source of this liquid, beside farmland, feeds the farm. */
export function feedsFarmland(liquid: LiquidName): boolean {
  return FARMLAND_LIQUIDS.includes(liquid);
}

/** Prismarine's block faces, in its own index order, as unit normals. */
const FACE_NORMALS = [
  new Vec3(0, -1, 0),
  new Vec3(0, 1, 0),
  new Vec3(0, 0, -1),
  new Vec3(0, 0, 1),
  new Vec3(-1, 0, 0),
  new Vec3(1, 0, 0),
] as const;

/** Whether a block is the liquid's source state: its lowest level, which is the only one a bucket scoops. */
export function isLiquidSource(bot: Bot, block: WorldBlock | null, liquid: LiquidName): boolean {
  const definition = bot.registry.blocksByName[liquid];
  return block !== null && definition !== undefined && block.stateId === definition.minStateId;
}

/**
 * The source feeding a flowing cell, when one is close enough to walk to.
 *
 * A fill named at flowing water fails in run 10 after a five-second walk that
 * dug on the way. Water states run from the source upward with distance, so
 * the cells around a flow lead back to it; a bounded spread over the liquid
 * from the named cell finds the source or says there is none.
 */
export function sourceFeeding(bot: Bot, cell: Vec3, liquid: LiquidName): Vec3 | null {
  const definition = bot.registry.blocksByName[liquid];
  if (!definition) return null;
  const seen = new Set([`${cell.x},${cell.y},${cell.z}`]);
  let frontier = [cell];
  for (let step = 0; step <= FLOW_TRACE_CELLS; step += 1) {
    const next: Vec3[] = [];
    for (const current of frontier) {
      const block = bot.blockAt(current);
      if (block?.name !== liquid) continue;
      if (block.stateId === definition.minStateId) return current;
      for (const offset of [...HORIZONTAL, new Vec3(0, 1, 0), new Vec3(0, -1, 0)]) {
        const neighbour = current.plus(offset);
        const key = `${neighbour.x},${neighbour.y},${neighbour.z}`;
        if (seen.has(key)) continue;
        seen.add(key);
        next.push(neighbour);
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * Whether the use ray from `eye` reaches the source's surface point without
 * meeting a solid block first. A block raycast never hits a fluid, so the
 * question is not "does the ray hit the water" but "does anything solid stop
 * it before the cell the water is in".
 */
export function sourceInSight(bot: Bot, eye: Vec3, target: Vec3): boolean {
  const point = target.offset(0.5, 0.9, 0.5);
  const toward = point.minus(eye);
  const distance = toward.norm();
  if (distance > USE_RAY_REACH || distance < 0.01) return false;
  const hit = bot.world.raycast(eye, toward.normalize(), distance);
  if (!hit) return true;
  const position = (Reflect.get(hit, "position") as { x: number; y: number; z: number } | undefined) ?? hit;
  return position.x === target.x && position.y === target.y && position.z === target.z;
}

export interface PourAim {
  /** The point to look at, so the server's own ray lands where this one did. */
  readonly lookAt: Vec3;
  /** The cell that holds the poured liquid afterwards. */
  readonly landing: Vec3;
  /** The solid cell the ray lands on; the liquid goes into the cell in front of it. */
  readonly surface: Vec3;
}

function hitCell(hit: unknown): Vec3 {
  const position = Reflect.get(hit as object, "position") as Vec3 | undefined;
  return (position ?? (hit as Vec3)).floored();
}

/**
 * Whether the ray reaches `landing` without passing through liquid first.
 *
 * A pour whose ray crossed lava turns that lava to obsidian too, once the
 * water it placed spreads back along the same line — and the empty bucket's
 * ray then meets that new wall instead of the water behind it. The in-rock run
 * lost sixty-one cells of water and its bucket to rays like that.
 */
function arrivesDry(bot: Bot, eye: Vec3, direction: Vec3, landing: Vec3): boolean {
  for (let travelled = 0; travelled <= USE_RAY_REACH; travelled += RAY_STEP) {
    const cell = eye.plus(direction.scaled(travelled)).floored();
    if (cell.equals(landing)) return true;
    if (isLiquid(bot.blockAt(cell))) return false;
  }
  return false;
}

/**
 * Where a full bucket poured from where the bot stands would put its liquid.
 *
 * The server decides a pour with one ray: a full bucket's ray ignores fluid,
 * stops at the first solid face within reach, and the liquid lands in the cell
 * in front of that face. So this asks that one question the same way — every
 * solid face in reach, a ray to it, landing = the cell the ray struck plus the
 * face it struck — and lets the caller say which landings it wants.
 *
 * `accepts` scores a landing, higher first, or returns null to refuse it; ties
 * go to the shortest ray. Choosing a cell and a face as two separate guesses is
 * what put water across the roof of a buried pool while its lava never changed.
 */
export function pourAim(bot: Bot, accepts: (landing: Vec3) => number | null): PourAim | null {
  const eye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
  const origin = eye.floored();
  const span = Math.ceil(USE_RAY_REACH);
  let best: { readonly aim: PourAim; readonly score: number; readonly distance: number } | null = null;
  for (let dx = -span; dx <= span; dx += 1) {
    for (let dy = -span; dy <= span; dy += 1) {
      for (let dz = -span; dz <= span; dz += 1) {
        const cell = origin.offset(dx, dy, dz);
        if (bot.blockAt(cell)?.boundingBox !== "block") continue;
        for (const normal of FACE_NORMALS) {
          const landing = cell.plus(normal);
          const score = accepts(landing);
          if (score === null || (best !== null && score < best.score)) continue;
          const lookAt = cell.offset(0.5, 0.5, 0.5).plus(normal.scaled(0.5));
          const distance = lookAt.distanceTo(eye);
          if (distance > USE_RAY_REACH || distance < RAY_STEP) continue;
          if (best !== null && score === best.score && distance >= best.distance) continue;
          if (!isReplaceableForPlacement(bot.blockAt(landing), bot.version)) continue;
          const direction = lookAt.minus(eye).scaled(1 / distance);
          const hit = bot.world.raycast(eye, direction, USE_RAY_REACH);
          if (hit === null) continue;
          const face = FACE_NORMALS[Number(Reflect.get(hit as object, "face") ?? -1)];
          const surface = hitCell(hit);
          if (face === undefined || !surface.plus(face).equals(landing)) continue;
          if (!arrivesDry(bot, eye, direction, landing)) continue;
          best = { aim: { lookAt, landing, surface }, score, distance };
        }
      }
    }
  }
  return best?.aim ?? null;
}

/** The blocks a pour made out of liquid, by name: obsidian from lava sources, cobblestone from flowing lava, stone... */
export type Formed = Readonly<Record<string, number>>;

/**
 * The cells around a pour that were not solid when it began, and which of them have held liquid. Liquid is what makes a
 * block here, so a cell counts as formed only when it held liquid (before the pour or at some tick after) and holds a
 * solid block now: a block placed into air or a gravel block that fell is not the pour's.
 */
export interface FormationWatch {
  readonly cells: readonly Vec3[];
  /** Indexes into `cells` of the ones seen holding liquid so far. */
  readonly wet: Set<number>;
  /** Per index of `cells`, the state id read last. */
  readonly stateIds: number[];
  /** Per index of `cells`, the block name the cell counted at that read (null: none). */
  readonly counted: (string | null)[];
}

/** The cells within the formation radius of `around` (a sphere, walked as one flat index over its bounding cube). */
function cellsAround(around: Vec3): Vec3[] {
  const side = 2 * FORMATION_RADIUS + 1;
  const cells: Vec3[] = [];
  for (let index = 0; index < side ** 3; index += 1) {
    const dx = (index % side) - FORMATION_RADIUS;
    const dy = (Math.floor(index / side) % side) - FORMATION_RADIUS;
    const dz = Math.floor(index / side ** 2) - FORMATION_RADIUS;
    if (dx * dx + dy * dy + dz * dz <= FORMATION_RADIUS * FORMATION_RADIUS) cells.push(around.offset(dx, dy, dz));
  }
  return cells;
}

/** Start watching the cells within the formation radius of `around`, before the liquid lands. */
export function watchFormations(bot: Bot, around: Vec3): FormationWatch {
  const cells: Vec3[] = [];
  const wet = new Set<number>();
  const stateIds: number[] = [];
  const counted: (string | null)[] = [];
  for (const cell of cellsAround(around)) {
    const block = bot.blockAt(cell);
    if (block === null || block.boundingBox === "block") continue;
    if (isLiquid(block)) wet.add(cells.length);
    cells.push(cell);
    stateIds.push(bot.world.getBlockStateId(cell));
    counted.push(null);
  }
  return { cells, wet, stateIds, counted };
}

/**
 * The solid blocks the watched cells that held liquid hold now, counted by name. Unloaded cells say nothing.
 *
 * A cell's name, box and liquid-ness all derive from its state id, so a cell whose id is unchanged since the last read
 * keeps what it counted then, and only a changed id is read as a block (spec D2). `wet` changes only at a liquid read:
 * a cell that held liquid at any read stays wet. Unloaded cells and air are both id 0 and count nothing.
 */
export function observeFormations(bot: Bot, watch: FormationWatch): Formed {
  const formed: Record<string, number> = {};
  watch.cells.forEach((cell, index) => {
    const id = bot.world.getBlockStateId(cell);
    if (id !== watch.stateIds[index]) {
      watch.counted[index] = countedName(bot, watch, cell, index);
      watch.stateIds[index] = id;
    }
    const name = watch.counted[index];
    if (name !== null) formed[name] = (formed[name] ?? 0) + 1;
  });
  return formed;
}

/** The name a watched cell counts as now: its block's name when it is solid and held liquid before; null otherwise. */
function countedName(bot: Bot, watch: FormationWatch, cell: Vec3, index: number): string | null {
  const block = bot.blockAt(cell);
  if (block === null) return null;
  if (isLiquid(block)) {
    watch.wet.add(index);
    return null;
  }
  return block.boundingBox === "block" && watch.wet.has(index) ? block.name : null;
}

function sameFormed(left: Formed, right: Formed): boolean {
  const names = Object.keys(left);
  return names.length === Object.keys(right).length && names.every((name) => left[name] === right[name]);
}

/** Count until 40 quiet server ticks, 100 total ticks, or a stopped server clock (T11b, 2026-11-15). */
export async function settleFormations(
  bot: Bot,
  watch: FormationWatch,
  signal: AbortSignal | undefined,
  clock: Pick<WorldAgeOptions, "now" | "sleep"> = {},
): Promise<{ readonly formed: Formed; readonly ended: "quiet" | "timeout" | "stalled" }> {
  signal?.throwIfAborted();
  let startAge = bot.time?.age;
  let last = observeFormations(bot, watch);
  const elapsedTicks = () => startAge == null ? 0 : (bot.time?.age ?? startAge) - startAge;
  for (;;) {
    const remaining = SPREAD_TIMEOUT_TICKS - elapsedTicks();
    if (remaining <= 0) return { formed: last, ended: "timeout" };
    const ended = await waitForWorldAge(bot, Math.min(SERVER_ANSWER_TICKS, remaining), {
      ...clock, signal, wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, pollMs: 50,
      until: () => {
        startAge ??= bot.time?.age;
        const next = observeFormations(bot, watch);
        const changed = !sameFormed(next, last);
        last = next;
        return changed;
      },
    });
    if (ended === "stalled") return { formed: last, ended: "stalled" };
    if (elapsedTicks() >= SPREAD_TIMEOUT_TICKS) return { formed: last, ended: "timeout" };
    if (ended === "moved") return { formed: last, ended: "quiet" };
  }
}

/** The bucket action needs only the formations; mining also needs whether the server answered. */
export async function settledFormations(bot: Bot, watch: FormationWatch, signal: AbortSignal | undefined): Promise<Formed> {
  return (await settleFormations(bot, watch, signal)).formed;
}
