/**
 * What a build does last: take its scaffold down, refill its route digs.
 *
 * The scaffold goes first, so a dug cell that held a scaffold block is clear to refill. The refill is a second pass of
 * the same loop with its own policy: it digs nothing and reopens none of the bot's own regions, so it cannot make a
 * new hole to fill. A cell it cannot fill is reported with its reason; nothing here retries it.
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
  type PlacedScaffold,
} from "./build-process.js";
import type { RouteDig } from "./route-digs.js";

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
  /** Digs to fill, each with the block chosen for it. */
  readonly cells: readonly BuildCell[];
  /** Digs already holding the block the pass gave them, on an earlier attempt. */
  readonly filled: number;
  readonly left: readonly { readonly position: BlockPosition; readonly reason: HoleLeft }[];
}

/** The game's name of the empty block (state 0), the name the build's cells use for air. */
const airName = (bot: Bot): string => bot.registry.blocksByStateId[0]!.name;

/** Whether the scaffold block placed at a cell still stands there. */
const standsStill = (bot: Bot, placed: PlacedScaffold): boolean => bot.blockAt(asVec3(placed.position))?.stateId === placed.stateId;

/**
 * Takes the scaffold down after a complete build: every block the routes placed (in any attempt) that is no cell of
 * the structure and still stands, highest first, through the build's own loop with those cells as air (the
 * structure's cells stay as they are, so they stay protected). One pass: scaffold this pass places itself, or cannot
 * reach, stays and is reported; scaffold already gone (taken down by an earlier attempt, a reflex or another bot) is
 * skipped and counts as removed. A failure here never fails the build, except an abort, which a resume runs again.
 */
async function takeScaffoldDown(
  bot: Bot,
  request: BuildRequest,
  built: BuildResult,
  scaffold: ReadonlyMap<number, PlacedScaffold>,
): Promise<BuildResult> {
  if (scaffold.size === 0) return built;
  const structure = new Set(request.cells.map((cell) => keyOf(cell.position)));
  const temporary = [...scaffold.entries()].filter(([key]) => !structure.has(key)).map(([, placed]) => placed);
  const standing = temporary.filter((placed) => standsStill(bot, placed)).sort((a, b) => b.position.y - a.position.y);
  if (standing.length > 0) {
    try {
      await build(bot, { ...request, removeWrongBlocks: true, cells: [...request.cells, ...standing.map(({ position }) => ({ position, blockName: airName(bot) }))] }, true);
    } catch (error) {
      request.signal?.throwIfAborted();
      void error;
    }
  }
  const left = standing.filter((placed) => standsStill(bot, placed)).map(({ position }) => position);
  return { ...built, scaffold: { placed: scaffold.size, removed: temporary.length - left.length, left } };
}

/** Why a route dig cannot be refilled, else null: its state, its place, what stands there, its owner. */
function leftBy(bot: Bot, bounds: ReturnType<typeof boundsOf>, dig: RouteDig): HoleLeft | null {
  const { x, y, z } = dig.position;
  if (!stateObservation(bot, dig.stateId).geometry.fullCube) return "not_ground";
  if (x < bounds.min.x - BUILD_REACH || x > bounds.max.x + BUILD_REACH) return "far";
  if (y < bounds.min.y - BUILD_REACH || y > bounds.max.y + BUILD_REACH) return "far";
  if (z < bounds.min.z - BUILD_REACH || z > bounds.max.z + BUILD_REACH) return "far";
  const block = bot.blockAt(asVec3(dig.position));
  if (block === null) return "not_loaded";
  const now = observeMineflayerBlock(block);
  if (!now.traits.empty || now.traits.liquid !== null) return "occupied";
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
 * on an earlier attempt is filled already; any other is left with its reason, or given a block.
 */
function selectRefill(bot: Bot, request: BuildRequest, progress: BuildProgress): RefillSelection {
  const bounds = boundsOf(request.cells);
  const carried = carriedCounts(bot);
  const cells: BuildCell[] = [];
  const left: { position: BlockPosition; reason: HoleLeft }[] = [];
  let filled = 0;
  for (const dig of [...progress.routeDigs.values()].sort((a, b) => a.position.y - b.position.y)) {
    const given = progress.refillGiven.get(keyOf(dig.position));
    const block = bot.blockAt(asVec3(dig.position));
    if (given !== undefined && block?.name === given) {
      filled += 1;
      continue;
    }
    const reason = leftBy(bot, bounds, dig);
    if (reason !== null) {
      left.push({ position: dig.position, reason });
      continue;
    }
    const name = refillBlock(bot, request, progress, dig, carried);
    if (name === null) left.push({ position: dig.position, reason: "block_not_carried" });
    else cells.push({ position: dig.position, blockName: name });
  }
  return { cells, filled, left };
}

/**
 * The build's last step. A complete build takes its scaffold down first; then, when the request asks for refill
 * (`refillMovements`), the refill pass puts the route digs back, and the scaffold the pass placed comes down. Errors of
 * the pass are dropped, except an abort, which a resume runs again. The holes: the digs, those filled, those left with
 * their reason and the cells the pass did not fill (`not_filled`).
 */
export async function finishBuild(bot: Bot, request: BuildRequest, built: BuildResult, progress: BuildProgress): Promise<BuildResult> {
  const scaffolded = built.status === "complete" ? await takeScaffoldDown(bot, request, built, progress.scaffold) : built;
  const refillMovements = request.refillMovements;
  if (refillMovements === undefined) return scaffolded;

  const selection = selectRefill(bot, request, progress);
  const names = [...new Set(selection.cells.map((cell) => cell.blockName))];
  const correct = built.cells.filter(({ state }) => state.kind === "correct").map(({ cell }) => cell);
  const pass: BuildRequest = {
    ...request,
    movements: (protectedCells) => refillMovements(protectedCells, names),
    routeMovements: undefined,
    refillMovements: undefined,
    stopSignal: undefined,
    removeWrongBlocks: false,
    cells: [...correct, ...selection.cells],
  };
  const holding = (cell: BuildCell): boolean => {
    const block = bot.blockAt(asVec3(cell.position));
    return block !== null && holdsCell(block, cell);
  };
  if (selection.cells.length > 0) {
    try {
      await build(bot, pass, "refill", progress.refill);
      // The take-down rebuilds the cells it is given: only the digs the pass filled, never one it left unfilled (the refill never digs).
      const filled = selection.cells.filter(holding);
      await takeScaffoldDown(bot, { ...pass, cells: [...correct, ...filled], movements: request.movements, routeMovements: request.routeMovements }, scaffolded, progress.refill.scaffold);
    } catch (error) {
      request.signal?.throwIfAborted();
      void error;
    }
  }

  const notFilled = selection.cells.filter((cell) => !holding(cell)).map(({ position }) => ({ position, reason: "not_filled" as const }));
  return {
    ...scaffolded,
    holes: {
      dug: progress.routeDigs.size,
      filled: selection.filled + selection.cells.filter(holding).length,
      left: [...selection.left, ...notFilled],
    },
  };
}
