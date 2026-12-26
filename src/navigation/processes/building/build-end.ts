/**
 * What a build does last: take its scaffold down, refill its route digs.
 *
 * The scaffold goes first, so a dug cell that held a scaffold block is clear to refill, and what the take-down's routes
 * dig is refilled with the rest. The refill is a second pass of the same loop with its own policy: it digs nothing and
 * reopens none of the bot's own regions, so it cannot make a new hole to fill; the walks that take its scaffold down
 * follow that policy too. A cell it cannot fill is reported with its reason; another round follows one that filled a
 * hole or freed one of its own scaffold, a few at most.
 */
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import { likeliestOrdinaryDrop } from "../../../world/block-drops.js";
import { foreignRegionAt } from "../../../world/protected-regions.js";
import type { BlockPosition } from "../../index.js";
import { isFallbackScaffoldBlock, placesStandingCube } from "../../mineflayer/movement-policy.js";
import { observeMineflayerBlock, stateObservation } from "../../mineflayer/world.js";
import { holdsCell, type BuildCell } from "./build-cell.js";
import {
  BUILD_REACH,
  boundsOf,
  build,
  carriedCounts,
  keyOf,
  type BuildProgress,
  type BuildRequest,
  type BuildResult,
} from "./build-process.js";
import type { RouteDig } from "./route-digs.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

/** A round of the refill pass can put scaffold where the last one took it from: this ends it. */
const MAX_REFILL_ROUNDS = 3;

/** Why a route dig was left unfilled. */
export const HOLE_LEFT_REASONS = [
  "not_ground",
  "far",
  "occupied",
  "not_loaded",
  "foreign_region",
  "block_not_carried",
  "not_filled",
] as const;

export type HoleLeft = (typeof HOLE_LEFT_REASONS)[number];

interface RefillSelection {
  /** Digs to fill, each with the block chosen for it; those an earlier attempt filled with theirs included. */
  readonly cells: readonly BuildCell[];
  readonly left: readonly { readonly position: BlockPosition; readonly reason: HoleLeft }[];
}

/**
 * Why a route dig cannot be refilled, else null: its state, its place, what stands there, its owner. The pass's own
 * `scaffold` standing there does not count: an abort left it, and the pass takes it down.
 */
function leftBy(bot: Bot, bounds: ReturnType<typeof boundsOf>, dig: RouteDig, scaffold: BuildProgress["scaffold"]): HoleLeft | null {
  const { x, y, z } = dig.position;
  if (!stateObservation(bot, dig.stateId).geometry.fullCube) return "not_ground";
  if (x < bounds.min.x - BUILD_REACH || x > bounds.max.x + BUILD_REACH) return "far";
  if (y < bounds.min.y - BUILD_REACH || y > bounds.max.y + BUILD_REACH) return "far";
  if (z < bounds.min.z - BUILD_REACH || z > bounds.max.z + BUILD_REACH) return "far";
  const block = bot.blockAt(asVec3(dig.position));
  if (block === null) return "not_loaded";
  const now = observeMineflayerBlock(block);
  const ours = scaffold.get(keyOf(dig.position))?.stateId === block.stateId;
  if (!ours && (!now.traits.empty || now.traits.liquid !== null)) return "occupied";
  if (foreignRegionAt(bot, dig.position) !== null) return "foreign_region";
  return null;
}

/**
 * The block a dig is refilled with: the one recorded for it when still carried; else the first of (a) the likeliest
 * ordinary drop of the dug block, (b) the dug block, each only when it places a standing cube, then (c) the request's
 * blocks the bot carries most of, each only when it is common building stock. The first carried one, its count drawn
 * down; recorded so a resume gives the same block back.
 */
function refillBlock(
  bot: Bot,
  request: BuildRequest,
  progress: BuildProgress,
  dig: RouteDig,
  carried: Map<string, number>,
): string | null {
  const key = keyOf(dig.position);
  const dugName = bot.registry.blocksByStateId[dig.stateId]?.name;
  const drop = dugName === undefined ? null : likeliestOrdinaryDrop(dugName, bot.version);
  // Empty cells are not filtered out here: they are no fallback scaffold and nothing carries them, so they never win.
  const requested = [...new Set(request.cells.map((cell) => cell.blockName))].sort((a, b) => (carried.get(b) ?? 0) - (carried.get(a) ?? 0));
  const candidates = [
    progress.refillGiven.get(key),
    drop !== null && placesStandingCube(bot, drop) ? drop : undefined,
    dugName !== undefined && placesStandingCube(bot, dugName) ? dugName : undefined,
    ...requested.filter((name) => isFallbackScaffoldBlock(bot, name)),
  ];
  const name = candidates.find((candidate): candidate is string => candidate !== undefined && (carried.get(candidate) ?? 0) > 0);
  if (name === undefined) return null;
  carried.set(name, (carried.get(name) ?? 0) - 1);
  progress.refillGiven.set(key, name);
  return name;
}

/**
 * Chooses what the refill pass fills: each route dig of the build, lowest first. A dig holding the block the pass gave it
 * on an earlier attempt stays a cell of the pass, so its take-down never digs it (that block may have been its scaffold);
 * any other is left with its reason, or given a block.
 */
function selectRefill(bot: Bot, request: BuildRequest, progress: BuildProgress): RefillSelection {
  const bounds = boundsOf(request.cells);
  const carried = carriedCounts(bot);
  const cells: BuildCell[] = [];
  const left: { position: BlockPosition; reason: HoleLeft }[] = [];
  for (const dig of [...progress.routeDigs.values()].sort((a, b) => a.position.y - b.position.y)) {
    const given = progress.refillGiven.get(keyOf(dig.position));
    const block = bot.blockAt(asVec3(dig.position));
    if (given !== undefined && block?.name === given) {
      cells.push({ position: dig.position, blockName: given });
      continue;
    }
    const reason = leftBy(bot, bounds, dig, progress.refill.scaffold);
    if (reason !== null) {
      left.push({ position: dig.position, reason });
      continue;
    }
    const name = refillBlock(bot, request, progress, dig, carried);
    if (name === null) left.push({ position: dig.position, reason: "block_not_carried" });
    else cells.push({ position: dig.position, blockName: name });
  }
  return { cells, left };
}

/** Whether the cell holds its block. */
function holding(bot: Bot, cell: BuildCell): boolean {
  const block = bot.blockAt(asVec3(cell.position));
  return block !== null && holdsCell(block, cell);
}

/** Whether a block stands in the cell, whatever it is. */
const solid = (bot: Bot, cell: BuildCell): boolean => bot.blockAt(asVec3(cell.position))?.boundingBox === "block";

/**
 * One round of the refill: the pass over `digs`, then its own scaffold down. Returns the digs a block of another kind
 * kept the pass out of (its own scaffold, usually). Errors are dropped, except an abort.
 */
async function refillRound(
  bot: Bot,
  request: BuildRequest,
  digs: readonly BuildCell[],
  correct: readonly BuildCell[],
  scaffolded: BuildResult,
  progress: BuildProgress,
): Promise<readonly BuildCell[]> {
  const refillMovements = request.refillMovements!;
  const names = [...new Set(digs.map((cell) => cell.blockName))];
  const pass: BuildRequest = {
    ...request,
    movements: (protectedCells) => refillMovements(protectedCells, names),
    routeMovements: undefined,
    refillMovements: undefined,
    stopSignal: undefined,
    removeWrongBlocks: false,
    cells: [...correct, ...digs],
  };
  let held: readonly BuildCell[] = [];
  try {
    await build(bot, pass, "refill", progress.refill);
    held = digs.filter((cell) => !holding(bot, cell) && solid(bot, cell));
    // The take-down rebuilds the cells it is given: only the digs the pass filled, never one it left unfilled (the refill never digs).
    const cells = [...correct, ...digs.filter((cell) => holding(bot, cell))];
    const kept = new Set(cells.map((cell) => keyOf(cell.position)));
    // It breaks its scaffold as the build does, but walks as the refill does: a hole dug on the way would stay.
    const route: BuildRequest["route"] = (options) => request.route({ ...options, movements: refillMovements(kept, names) });
    // A drop in a hole still open stays there: walking in for it starts the next round down the hole, which the bot
    // leaves by putting the same block back (rf-1).
    const stillOpen = new Set(digs.filter((cell) => !holding(bot, cell)).map((cell) => keyOf(cell.position)));
    await takeScaffoldDown(bot, { ...pass, cells, route, movements: request.movements }, scaffolded, progress.refill, (position) => stillOpen.has(keyOf(position)));
  } catch (error) {
    request.signal?.throwIfAborted();
    void error;
  }
  return held;
}

/**
 * The build's last step. A complete build takes its scaffold down first; then, when the request asks for refill
 * (`refillMovements`), the refill pass puts the route digs back, and the scaffold the pass placed comes down. Errors of
 * the pass are dropped, except an abort, which a resume runs again. The holes: the digs, those filled, those left with
 * their reason and the cells the pass did not fill (`not_filled`).
 */
export async function finishBuild(bot: Bot, request: BuildRequest, built: BuildResult, progress: BuildProgress): Promise<BuildResult> {
  const scaffolded = built.status === "complete" ? await takeScaffoldDown(bot, request, built, progress) : built;
  if (request.refillMovements === undefined) return scaffolded;

  let selection = selectRefill(bot, request, progress);
  const correct = built.cells.filter(({ state }) => state.kind === "correct").map(({ cell }) => cell);
  const unfilled = () => selection.cells.filter((cell) => !holding(bot, cell));
  // The pass's own scaffold may stand in a hole until it comes down, and a block may only be picked up on the way: another
  // round follows one that filled a hole, freed one or got a block for one more. The first round runs whenever there are
  // digs: an aborted attempt may have left its scaffold standing.
  for (let round = 0; round < MAX_REFILL_ROUNDS && selection.cells.length > 0; round += 1) {
    const before = unfilled().length;
    const held = await refillRound(bot, request, selection.cells, correct, scaffolded, progress);
    const filledOne = unfilled().length < before;
    const freed = held.some((cell) => !solid(bot, cell));
    const next = selectRefill(bot, request, progress);
    const oneMore = next.cells.length > selection.cells.length;
    selection = next;
    if (unfilled().length === 0 || !(filledOne || freed || oneMore)) break;
  }

  const notFilled = unfilled().map(({ position }) => ({ position, reason: "not_filled" as const }));
  return {
    ...scaffolded,
    holes: {
      dug: progress.routeDigs.size,
      filled: selection.cells.length - notFilled.length,
      left: [...selection.left, ...notFilled],
    },
  };
}
